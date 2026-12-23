use std::ffi::c_void;
use std::fmt;
use std::path::{Component, Path, PathBuf};
use std::ptr::{null, null_mut};

use serde::Serialize;
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_SUCCESS, GetLastError, HANDLE, INVALID_HANDLE_VALUE, LocalFree,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    SE_FILE_OBJECT, SetNamedSecurityInfoW,
};
use windows_sys::Win32::Security::{
    ACL, DACL_SECURITY_INFORMATION, GetSecurityDescriptorDacl, GetTokenInformation,
    PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, TOKEN_QUERY, TOKEN_USER, TokenUser,
};
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, CreateFileW, FILE_ATTRIBUTE_DIRECTORY,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    FILE_NAME_NORMALIZED, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
    FILE_SHARE_WRITE, GetFileInformationByHandle, GetFinalPathNameByHandleW, OPEN_EXISTING,
    VOLUME_NAME_DOS,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AclResult {
    pub ok: bool,
    pub dir: String,
    pub user_sid: String,
    pub sddl: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathCheckResult {
    pub ok: bool,
    pub root: String,
    pub target: String,
    pub canonical_root: String,
    pub canonical_target: String,
    pub exists: bool,
}

#[derive(Debug, Clone)]
pub struct GuardPathError {
    pub code: &'static str,
    pub message: String,
}

impl GuardPathError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl fmt::Display for GuardPathError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for GuardPathError {}

pub struct HandleGuard(pub HANDLE);

impl Drop for HandleGuard {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

struct LocalFreeGuard(*mut c_void);

impl Drop for LocalFreeGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                LocalFree(self.0);
            }
        }
    }
}

pub fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn wide_slice_to_string(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}

/// Reject dangerous raw Windows path constructs before any OS normalization:
/// `\\?\`, `\\.\`, `\??\`, `..` segments, NUL/control bytes, or ADS `:` after drive prefix.
pub fn validate_raw_path(raw: &str) -> Result<(), GuardPathError> {
    if raw.trim().is_empty() {
        return Err(GuardPathError::new("EMPTY_PATH", "path must not be empty"));
    }
    if raw.bytes().any(|b| b < 0x20) {
        return Err(GuardPathError::new(
            "CONTROL_CHAR_FORBIDDEN",
            "path contains control or NUL byte",
        ));
    }

    let norm_slashes = raw.replace('/', "\\");
    if norm_slashes.starts_with(r"\\?\")
        || norm_slashes.starts_with(r"\\.\")
        || norm_slashes.starts_with(r"\??\")
    {
        return Err(GuardPathError::new(
            "DEVICE_PREFIX_FORBIDDEN",
            format!("forbidden extended/device path prefix: {raw}"),
        ));
    }

    for seg in norm_slashes.split('\\') {
        if seg == ".." {
            return Err(GuardPathError::new(
                "TRAVERSAL_FORBIDDEN",
                format!("parent directory traversal '..' rejected: {raw}"),
            ));
        }
    }

    let bytes = raw.as_bytes();
    let after_drive = if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        &raw[2..]
    } else {
        raw
    };
    if after_drive.contains(':') {
        return Err(GuardPathError::new(
            "ADS_FORBIDDEN",
            format!("alternate data stream ':' rejected: {raw}"),
        ));
    }

    Ok(())
}

fn is_windows_absolute(raw: &str) -> bool {
    let b = raw.as_bytes();
    (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/'))
        || raw.starts_with(r"\\")
        || raw.starts_with("//")
}

pub(crate) fn open_handle(path: &Path, open_reparse_point: bool) -> Result<(HandleGuard, u32), u32> {
    let wide = to_wide_null(&path.to_string_lossy());
    let mut flags = FILE_FLAG_BACKUP_SEMANTICS;
    if open_reparse_point {
        flags |= FILE_FLAG_OPEN_REPARSE_POINT;
    }
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            null(),
            OPEN_EXISTING,
            flags,
            null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE || handle.is_null() {
        return Err(unsafe { GetLastError() });
    }
    let guard = HandleGuard(handle);
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe { GetFileInformationByHandle(guard.0, &mut info) };
    if ok == 0 {
        return Err(unsafe { GetLastError() });
    }
    Ok((guard, info.dwFileAttributes))
}

fn strip_extended_prefix(p: &str) -> String {
    if let Some(unc) = p.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(dos) = p.strip_prefix(r"\\?\") {
        dos.to_string()
    } else {
        p.to_string()
    }
}

fn final_path_from_handle(handle: HANDLE) -> Result<String, GuardPathError> {
    let mut buf = vec![0u16; 512];
    let flags = FILE_NAME_NORMALIZED | VOLUME_NAME_DOS;
    loop {
        let len =
            unsafe { GetFinalPathNameByHandleW(handle, buf.as_mut_ptr(), buf.len() as u32, flags) };
        if len == 0 {
            let err = unsafe { GetLastError() };
            return Err(GuardPathError::new(
                "CANONICALIZE_FAILED",
                format!("GetFinalPathNameByHandleW failed with Win32 error {err}"),
            ));
        }
        let len_usize = len as usize;
        if len_usize < buf.len() {
            let raw = String::from_utf16_lossy(&buf[..len_usize]);
            return Ok(strip_extended_prefix(&raw));
        }
        buf.resize(len_usize + 16, 0);
    }
}

/// Inspect existing path components with `FILE_FLAG_OPEN_REPARSE_POINT`, rejecting junctions/symlinks.
fn reject_reparse_in_tree(start_root: &Path, candidate: &Path) -> Result<bool, GuardPathError> {
    let mut check_paths: Vec<PathBuf> = Vec::new();
    if let Ok(rel_path) = candidate.strip_prefix(start_root) {
        let mut cur = start_root.to_path_buf();
        for comp in rel_path.components() {
            match comp {
                Component::Normal(seg) => {
                    cur.push(seg);
                    check_paths.push(cur.clone());
                }
                Component::CurDir => {}
                _ => {
                    return Err(GuardPathError::new(
                        "TRAVERSAL_FORBIDDEN",
                        "unexpected non-normal path component",
                    ));
                }
            }
        }
    } else {
        let mut cur = PathBuf::new();
        for comp in candidate.components() {
            cur.push(comp.as_os_str());
            if matches!(comp, Component::Normal(_)) {
                check_paths.push(cur.clone());
            }
        }
    }

    let mut target_exists = false;
    for (idx, p) in check_paths.iter().enumerate() {
        match open_handle(p, true) {
            Ok((_h, attrs)) => {
                if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
                    return Err(GuardPathError::new(
                        "REPARSE_POINT_FORBIDDEN",
                        format!("reparse point/junction/symlink rejected: {}", p.display()),
                    ));
                }
                if idx + 1 == check_paths.len() {
                    target_exists = true;
                }
            }
            Err(2) | Err(3) => break,
            Err(code) => {
                return Err(GuardPathError::new(
                    "PATH_INSPECT_FAILED",
                    format!("failed to inspect {} with Win32 error {code}", p.display()),
                ));
            }
        }
    }
    Ok(target_exists)
}

/// Canonical handle-based Windows path jail verifying `target` resides strictly inside `root + "\\"`.
pub fn check_path_in_root(root: &str, target: &str) -> Result<PathCheckResult, GuardPathError> {
    validate_raw_path(root)?;
    validate_raw_path(target)?;

    let (root_guard, root_attrs) = open_handle(Path::new(root), true).map_err(|code| {
        GuardPathError::new(
            "ROOT_INVALID",
            format!("cannot open root '{root}' (Win32 error {code})"),
        )
    })?;
    if (root_attrs & FILE_ATTRIBUTE_DIRECTORY) == 0 {
        return Err(GuardPathError::new(
            "ROOT_NOT_DIRECTORY",
            format!("root is not a directory: {root}"),
        ));
    }
    if (root_attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        return Err(GuardPathError::new(
            "REPARSE_POINT_FORBIDDEN",
            format!("root directory itself is a reparse point: {root}"),
        ));
    }

    let canonical_root = final_path_from_handle(root_guard.0)?;
    let root_prefix_upper = format!("{}\\", canonical_root.trim_end_matches('\\').to_uppercase());

    let candidate = if is_windows_absolute(target) {
        PathBuf::from(target)
    } else {
        Path::new(&canonical_root).join(target)
    };

    let target_exists = reject_reparse_in_tree(Path::new(&canonical_root), &candidate)?;

    let canonical_target = if target_exists {
        let (target_guard, _) = open_handle(&candidate, false).map_err(|code| {
            GuardPathError::new(
                "TARGET_OPEN_FAILED",
                format!("cannot open target '{}' (Win32 error {code})", candidate.display()),
            )
        })?;
        final_path_from_handle(target_guard.0)?
    } else {
        canonicalize_nonexistent(&candidate)?
    };

    if !canonical_target.to_uppercase().starts_with(&root_prefix_upper) {
        return Err(GuardPathError::new(
            "OUTSIDE_ROOT",
            format!("target '{canonical_target}' is outside root '{canonical_root}\\'"),
        ));
    }

    Ok(PathCheckResult {
        ok: true,
        root: root.to_string(),
        target: target.to_string(),
        canonical_root,
        canonical_target,
        exists: target_exists,
    })
}

fn canonicalize_nonexistent(candidate: &Path) -> Result<String, GuardPathError> {
    let mut existing = candidate;
    let mut tail: Vec<String> = Vec::new();
    let mut canonical_ancestor = None;
    loop {
        match open_handle(existing, true) {
            Ok((h, attrs)) => {
                if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
                    return Err(GuardPathError::new(
                        "REPARSE_POINT_FORBIDDEN",
                        format!("ancestor is a reparse point: {}", existing.display()),
                    ));
                }
                drop(h);
                let (real_h, _) = open_handle(existing, false).map_err(|code| {
                    GuardPathError::new(
                        "ANCESTOR_OPEN_FAILED",
                        format!("cannot open ancestor '{}' (Win32 error {code})", existing.display()),
                    )
                })?;
                canonical_ancestor = Some(final_path_from_handle(real_h.0)?);
                break;
            }
            Err(2) | Err(3) => {
                let Some(name) = existing.file_name() else {
                    break;
                };
                tail.push(name.to_string_lossy().into_owned());
                let Some(parent) = existing.parent() else {
                    break;
                };
                existing = parent;
            }
            Err(code) => {
                return Err(GuardPathError::new(
                    "ANCESTOR_INSPECT_FAILED",
                    format!("cannot inspect '{}' (Win32 error {code})", existing.display()),
                ));
            }
        }
    }
    let mut base = canonical_ancestor.ok_or_else(|| {
        GuardPathError::new(
            "OUTSIDE_ROOT",
            format!("no existing ancestor for {}", candidate.display()),
        )
    })?;
    for seg in tail.into_iter().rev() {
        if !base.ends_with('\\') {
            base.push('\\');
        }
        base.push_str(&seg);
    }
    Ok(base)
}

/// Query current process token user SID string (e.g. `S-1-5-21-...`).
pub fn current_user_sid_string() -> Result<String, GuardPathError> {
    let mut token: HANDLE = null_mut();
    let ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) };
    if ok == 0 {
        let err = unsafe { GetLastError() };
        return Err(GuardPathError::new(
            "OPEN_TOKEN_FAILED",
            format!("OpenProcessToken failed with Win32 error {err}"),
        ));
    }
    let token_guard = HandleGuard(token);

    let mut needed: u32 = 0;
    unsafe {
        GetTokenInformation(token_guard.0, TokenUser, null_mut(), 0, &mut needed);
    }
    if needed == 0 {
        let err = unsafe { GetLastError() };
        return Err(GuardPathError::new(
            "TOKEN_INFO_FAILED",
            format!("GetTokenInformation size query failed with Win32 error {err}"),
        ));
    }

    let mut buf = vec![0u64; (needed as usize).div_ceil(8)];
    let ok = unsafe {
        GetTokenInformation(
            token_guard.0,
            TokenUser,
            buf.as_mut_ptr().cast::<c_void>(),
            (buf.len() * 8) as u32,
            &mut needed,
        )
    };
    if ok == 0 {
        let err = unsafe { GetLastError() };
        return Err(GuardPathError::new(
            "TOKEN_INFO_FAILED",
            format!("GetTokenInformation(TokenUser) failed with Win32 error {err}"),
        ));
    }

    let token_user = unsafe { &*(buf.as_ptr().cast::<TOKEN_USER>()) };
    let mut sid_wstr: *mut u16 = null_mut();
    let ok = unsafe { ConvertSidToStringSidW(token_user.User.Sid, &mut sid_wstr) };
    if ok == 0 || sid_wstr.is_null() {
        let err = unsafe { GetLastError() };
        return Err(GuardPathError::new(
            "CONVERT_SID_FAILED",
            format!("ConvertSidToStringSidW failed with Win32 error {err}"),
        ));
    }
    let _sid_guard = LocalFreeGuard(sid_wstr.cast::<c_void>());

    let mut len = 0usize;
    unsafe {
        while *sid_wstr.add(len) != 0 {
            len += 1;
        }
        let slice = std::slice::from_raw_parts(sid_wstr, len);
        Ok(String::from_utf16_lossy(slice))
    }
}

/// Apply protected NTFS DACL granting full control strictly to explicit current user SID + SYSTEM.
pub fn apply_profile_acl(dir: &str) -> Result<AclResult, GuardPathError> {
    validate_raw_path(dir)?;
    let path = Path::new(dir);
    if !path.exists() {
        std::fs::create_dir_all(path).map_err(|e| {
            GuardPathError::new("CREATE_DIR_FAILED", format!("failed to create '{dir}': {e}"))
        })?;
    }

    let (dir_guard, attrs) = open_handle(path, true).map_err(|code| {
        GuardPathError::new("DIR_OPEN_FAILED", format!("cannot open '{dir}' (Win32 error {code})"))
    })?;
    if (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0 {
        return Err(GuardPathError::new("NOT_DIRECTORY", format!("not a directory: {dir}")));
    }
    if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        return Err(GuardPathError::new(
            "REPARSE_POINT_FORBIDDEN",
            format!("refusing to apply ACL to reparse point/junction: {dir}"),
        ));
    }
    let canonical_dir = final_path_from_handle(dir_guard.0)?;
    drop(dir_guard);

    let user_sid = current_user_sid_string()?;
    let sddl = format!("D:P(A;OICI;FA;;;{user_sid})(A;OICI;FA;;;SY)");
    let sddl_wide = to_wide_null(&sddl);

    let mut sd: PSECURITY_DESCRIPTOR = null_mut();
    let ok = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl_wide.as_ptr(),
            SDDL_REVISION_1,
            &mut sd,
            null_mut(),
        )
    };
    if ok == 0 || sd.is_null() {
        let err = unsafe { GetLastError() };
        return Err(GuardPathError::new(
            "SDDL_PARSE_FAILED",
            format!("ConvertStringSecurityDescriptorToSecurityDescriptorW failed ({err})"),
        ));
    }
    let _sd_guard = LocalFreeGuard(sd);

    let mut dacl_present: i32 = 0;
    let mut p_dacl: *mut ACL = null_mut();
    let mut dacl_defaulted: i32 = 0;
    let ok = unsafe {
        GetSecurityDescriptorDacl(sd, &mut dacl_present, &mut p_dacl, &mut dacl_defaulted)
    };
    if ok == 0 || dacl_present == 0 || p_dacl.is_null() {
        let err = unsafe { GetLastError() };
        return Err(GuardPathError::new(
            "DACL_EXTRACT_FAILED",
            format!("GetSecurityDescriptorDacl failed ({err})"),
        ));
    }

    let wide_dir = to_wide_null(&canonical_dir);
    let rc = unsafe {
        SetNamedSecurityInfoW(
            wide_dir.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            p_dacl,
            null_mut(),
        )
    };
    if rc != ERROR_SUCCESS {
        return Err(GuardPathError::new(
            "SET_ACL_FAILED",
            format!("SetNamedSecurityInfoW returned Win32 error {rc}"),
        ));
    }

    Ok(AclResult {
        ok: true,
        dir: canonical_dir,
        user_sid,
        sddl,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn raw_path_validation_rejects_ads_device_and_traversal() {
        assert_eq!(validate_raw_path(r"\\?\C:\foo").unwrap_err().code, "DEVICE_PREFIX_FORBIDDEN");
        assert_eq!(validate_raw_path(r"\\.\C:\foo").unwrap_err().code, "DEVICE_PREFIX_FORBIDDEN");
        assert_eq!(validate_raw_path(r"C:\foo\..\bar").unwrap_err().code, "TRAVERSAL_FORBIDDEN");
        assert_eq!(
            validate_raw_path(r"C:\foo\report.txt:hidden.exe").unwrap_err().code,
            "ADS_FORBIDDEN"
        );
        assert_eq!(validate_raw_path("report.txt:stream").unwrap_err().code, "ADS_FORBIDDEN");
        assert!(validate_raw_path(r"C:\valid\中文目录\file.txt").is_ok());
    }

    #[test]
    fn acl_and_path_jail_allow_unicode_and_reject_junction_and_escape() {
        let base = std::env::temp_dir().join(format!("sg_acl_ut_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let root = base.join("中文沙箱根");
        let child = root.join("profile_sub");
        let outside = base.join("outside_target");
        std::fs::create_dir_all(&child).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let acl = apply_profile_acl(&child.to_string_lossy()).expect("ACL apply should succeed");
        assert!(acl.ok);
        assert!(acl.user_sid.starts_with("S-1-5-"));
        assert!(acl.sddl.contains(&acl.user_sid));
        // Current user must still be able to write/read/delete inside protected dir!
        let probe = child.join("probe.txt");
        std::fs::write(&probe, b"ok").unwrap();
        assert_eq!(std::fs::read(&probe).unwrap(), b"ok");
        std::fs::remove_file(&probe).unwrap();

        let ok_res = check_path_in_root(&root.to_string_lossy(), &child.to_string_lossy())
            .expect("child inside root should pass");
        assert!(ok_res.ok && ok_res.exists);

        // Target equal to root itself must be rejected (must be strictly inside root + "\").
        assert_eq!(
            check_path_in_root(&root.to_string_lossy(), &root.to_string_lossy())
                .unwrap_err()
                .code,
            "OUTSIDE_ROOT"
        );
        assert_eq!(
            check_path_in_root(&root.to_string_lossy(), &outside.to_string_lossy())
                .unwrap_err()
                .code,
            "OUTSIDE_ROOT"
        );

        // Create an NTFS junction inside root pointing outside and verify rejection.
        let junction = root.join("evil_junc");
        let status = Command::new("cmd")
            .args([
                "/c",
                "mklink",
                "/J",
                &junction.to_string_lossy(),
                &outside.to_string_lossy(),
            ])
            .status()
            .expect("mklink /J should execute");
        assert!(status.success());
        assert_eq!(
            check_path_in_root(&root.to_string_lossy(), &junction.to_string_lossy())
                .unwrap_err()
                .code,
            "REPARSE_POINT_FORBIDDEN"
        );
        assert_eq!(
            check_path_in_root(
                &root.to_string_lossy(),
                &junction.join("nested.txt").to_string_lossy()
            )
            .unwrap_err()
            .code,
            "REPARSE_POINT_FORBIDDEN"
        );

        let _ = std::fs::remove_dir(&junction);
        let _ = std::fs::remove_dir_all(&base);
    }
}
