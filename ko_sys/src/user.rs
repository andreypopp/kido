use std::ffi::{CStr, OsString};
use std::io;
use std::mem::MaybeUninit;
use std::os::unix::ffi::OsStringExt;
use std::path::PathBuf;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Account {
    pub login: Option<String>,
    pub full_name: Option<String>,
    pub shell: Option<PathBuf>,
}

pub fn login_shell() -> io::Result<Option<PathBuf>> {
    Ok(account(crate::sock::uid())?
        .and_then(|account| account.shell)
        .filter(|path| path.is_absolute()))
}

pub fn account(uid: u32) -> io::Result<Option<Account>> {
    // SAFETY: sysconf does not take pointers.
    let suggested = unsafe { libc::sysconf(libc::_SC_GETPW_R_SIZE_MAX) };
    let cap = 1024 * 1024;
    let mut size = usize::try_from(suggested).unwrap_or(1024).clamp(1024, cap);
    loop {
        let mut buffer = vec![0u8; size];
        let mut pwd = MaybeUninit::<libc::passwd>::uninit();
        let mut result = std::ptr::null_mut();
        let lookup = crate::retry::retry(|| {
            // SAFETY: pwd and result are writable and buffer has size writable bytes.
            crate::retry::check_code(unsafe {
                libc::getpwuid_r(
                    uid,
                    pwd.as_mut_ptr(),
                    buffer.as_mut_ptr().cast(),
                    size,
                    &mut result,
                )
            })
        });
        if let Err(error) = lookup {
            if error.raw_os_error() == Some(libc::ERANGE) && size < cap {
                size = size.saturating_mul(2).min(cap);
                continue;
            }
            return Err(error);
        }
        if result != pwd.as_mut_ptr() {
            return Ok(None);
        }
        // SAFETY: getpwuid_r returned success with result pointing to pwd.
        let pwd = unsafe { pwd.assume_init() };
        let bytes = |field: *const libc::c_char| {
            if field.is_null() {
                return None;
            }
            // SAFETY: the successful lookup gives terminated strings in the live buffer.
            Some(unsafe { CStr::from_ptr(field) }.to_bytes().to_vec())
        };
        return Ok(Some(Account {
            login: bytes(pwd.pw_name).and_then(|login| String::from_utf8(login).ok()),
            full_name: bytes(pwd.pw_gecos).and_then(|name| String::from_utf8(name).ok()),
            shell: bytes(pwd.pw_shell).map(|shell| PathBuf::from(OsString::from_vec(shell))),
        }));
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn current_user_has_an_absolute_login_shell() {
        assert!(super::login_shell().unwrap().unwrap().is_absolute());
    }
}
