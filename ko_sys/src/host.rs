use std::io;

pub fn name() -> io::Result<String> {
    let mut buffer = [0u8; 256];
    // SAFETY: the pointer and the length come from one live array; gethostname writes at most
    // that many bytes.
    let result = unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    let end = buffer
        .iter()
        .position(|byte| *byte == 0)
        .unwrap_or(buffer.len());
    let name = buffer.get(..end).unwrap_or_default();
    String::from_utf8(name.to_vec())
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

/// The physical memory in bytes.
pub fn physical_memory() -> io::Result<u64> {
    // SAFETY: sysconf takes no pointers.
    let (pages, size) = unsafe {
        (
            libc::sysconf(libc::_SC_PHYS_PAGES),
            libc::sysconf(libc::_SC_PAGESIZE),
        )
    };
    let positive = |value: libc::c_long| u64::try_from(value).ok().filter(|value| *value > 0);
    positive(pages)
        .zip(positive(size))
        .and_then(|(pages, size)| pages.checked_mul(size))
        .ok_or_else(|| io::Error::new(io::ErrorKind::Unsupported, "unknown physical memory"))
}

/// The memory that this process can use: the physical memory, or the lowest limit of its control
/// group (cgroup v2) and of the groups above it, if that is lower.
pub fn memory_limit() -> io::Result<u64> {
    let physical = physical_memory()?;
    #[cfg(target_os = "linux")]
    let physical = cgroup_limit().map_or(physical, |limit| physical.min(limit));
    Ok(physical)
}

#[cfg(target_os = "linux")]
fn cgroup_limit() -> Option<u64> {
    let groups = std::fs::read_to_string("/proc/self/cgroup").ok()?;
    let root = std::path::Path::new("/sys/fs/cgroup");
    let own = root.join(cgroup_path(&groups)?);
    own.ancestors()
        .take_while(|directory| directory.starts_with(root))
        .filter_map(|directory| std::fs::read_to_string(directory.join("memory.max")).ok())
        .filter_map(|text| memory_max(&text))
        .min()
}

/// The path of the cgroup v2 in `/proc/self/cgroup`, relative to the root of the hierarchy.
#[cfg(any(test, target_os = "linux"))]
fn cgroup_path(groups: &str) -> Option<&str> {
    groups
        .lines()
        .find_map(|line| line.strip_prefix("0::/"))
        .filter(|path| !path.split('/').any(|part| part == ".."))
}

/// `max` means no limit.
#[cfg(any(test, target_os = "linux"))]
fn memory_max(text: &str) -> Option<u64> {
    text.trim().parse().ok()
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_physical_memory_is_whole_pages() {
        // SAFETY: sysconf takes no pointers.
        let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
        let memory = super::physical_memory().unwrap();
        assert!(memory > 0);
        assert_eq!(memory % u64::try_from(page).unwrap(), 0);
        assert!(super::memory_limit().unwrap() <= memory);
    }

    #[test]
    fn the_cgroup_files_are_parsed() {
        let mixed = "1:name=systemd:/old\n0::/user.slice/app.scope\n";
        assert_eq!(super::cgroup_path(mixed), Some("user.slice/app.scope"));
        assert_eq!(super::cgroup_path("0::/\n"), Some(""));
        assert_eq!(super::cgroup_path("4:memory:/docker/abc\n"), None);
        assert_eq!(super::cgroup_path("0::/../outside\n"), None);
        assert_eq!(super::memory_max("1073741824\n"), Some(1_073_741_824));
        assert_eq!(super::memory_max("max\n"), None);
        assert_eq!(super::memory_max(""), None);
    }

    #[test]
    fn the_host_has_a_name() {
        assert!(!super::name().unwrap().is_empty());
    }
}
