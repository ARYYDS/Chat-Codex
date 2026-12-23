use std::fmt;
use std::fs::{File, OpenOptions, TryLockError};
use std::io::{Seek, SeekFrom, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};

const ERROR_SHARING_VIOLATION: i32 = 32;
const ERROR_LOCK_VIOLATION: i32 = 33;

#[derive(Debug)]
pub enum LockError {
    ProfileLocked { path: String },
    Io { path: String, message: String },
}

impl fmt::Display for LockError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ProfileLocked { path } => write!(f, "PROFILE_LOCKED: {path}"),
            Self::Io { path, message } => write!(f, "lock io error on {path}: {message}"),
        }
    }
}

impl std::error::Error for LockError {}

/// Compute sibling lockfile path `<profile_dir>.sandbox.lock` without ever touching
/// Chrome's internal `<profile_dir>\lockfile` (`FILE_FLAG_DELETE_ON_CLOSE`).
pub fn lock_path_for(profile_dir: &Path) -> PathBuf {
    let raw = profile_dir.to_string_lossy();
    let trimmed = trim_trailing_separators(&raw);
    PathBuf::from(format!("{trimmed}.sandbox.lock"))
}

fn trim_trailing_separators(raw: &str) -> &str {
    let mut s = raw;
    while s.len() > 3 && (s.ends_with('\\') || s.ends_with('/')) {
        s = &s[..s.len() - 1];
    }
    s
}

/// Kernel-enforced exclusive lock held on `<profile_dir>.sandbox.lock` for the
/// entire lifetime of a supervised Chrome Job Object.
#[derive(Debug)]
pub struct ProfileLock {
    file: Option<File>,
    path: PathBuf,
}

impl ProfileLock {
    pub fn acquire(profile_dir: &Path) -> Result<Self, LockError> {
        let lock_path = lock_path_for(profile_dir);
        let path_str = lock_path.to_string_lossy().into_owned();

        if let Some(parent) = lock_path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent).map_err(|e| LockError::Io {
                path: path_str.clone(),
                message: e.to_string(),
            })?;
        }

        // Omit FILE_SHARE_DELETE so best-effort Drop cleanup never marks an
        // actively-contended handle delete-pending.
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(&lock_path)
            .map_err(|e| {
                if matches!(
                    e.raw_os_error(),
                    Some(ERROR_SHARING_VIOLATION) | Some(ERROR_LOCK_VIOLATION)
                ) {
                    LockError::ProfileLocked {
                        path: path_str.clone(),
                    }
                } else {
                    LockError::Io {
                        path: path_str.clone(),
                        message: e.to_string(),
                    }
                }
            })?;

        match file.try_lock() {
            Ok(()) => {
                // Record owning supervisor PID for diagnostics (best effort).
                if file.seek(SeekFrom::Start(0)).is_ok() {
                    let _ = file.set_len(0);
                    let _ = writeln!(file, "pid={}", std::process::id());
                    let _ = file.flush();
                }
                Ok(Self {
                    file: Some(file),
                    path: lock_path,
                })
            }
            Err(TryLockError::WouldBlock) => Err(LockError::ProfileLocked { path: path_str }),
            Err(TryLockError::Error(e)) => {
                if matches!(
                    e.raw_os_error(),
                    Some(ERROR_SHARING_VIOLATION) | Some(ERROR_LOCK_VIOLATION)
                ) {
                    Err(LockError::ProfileLocked { path: path_str })
                } else {
                    Err(LockError::Io {
                        path: path_str,
                        message: e.to_string(),
                    })
                }
            }
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for ProfileLock {
    fn drop(&mut self) {
        if let Some(file) = self.file.take() {
            let _ = file.unlock();
            drop(file);
        }
        // Safe because FILE_SHARE_DELETE was omitted: fails harmlessly if another
        // supervisor concurrently opened the lockfile.
        let _ = std::fs::remove_file(&self.path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lock_path_is_sibling_not_chrome_internal_lockfile() {
        let p = Path::new(r"C:\sandbox_tmp\my_profile\");
        let lp = lock_path_for(p);
        assert_eq!(lp, PathBuf::from(r"C:\sandbox_tmp\my_profile.sandbox.lock"));
        assert_ne!(lp, PathBuf::from(r"C:\sandbox_tmp\my_profile\lockfile"));
    }

    #[test]
    fn try_lock_contends_and_releases_cleanly() {
        let base = std::env::temp_dir().join(format!(
            "sandbox_guard_lock_ut_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let profile = base.join("prof_a");
        std::fs::create_dir_all(&profile).unwrap();

        let lock1 = ProfileLock::acquire(&profile).expect("first lock should succeed");
        let lock_path = lock1.path().to_path_buf();
        assert!(lock_path.exists());
        assert!(!profile.join("lockfile").exists());

        match ProfileLock::acquire(&profile) {
            Err(LockError::ProfileLocked { path }) => {
                assert!(path.ends_with(".sandbox.lock"));
            }
            other => panic!("expected ProfileLocked, got {other:?}"),
        }

        drop(lock1);
        assert!(!lock_path.exists(), "lockfile should be removed when uncontended");

        let lock2 = ProfileLock::acquire(&profile).expect("re-lock after drop should succeed");
        drop(lock2);
        let _ = std::fs::remove_dir_all(&base);
    }
}
