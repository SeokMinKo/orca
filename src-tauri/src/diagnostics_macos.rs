use super::ProcessMemory;
use std::ffi::CStr;

/// This process plus the WebKit helpers macOS attributes to it.
pub fn own_processes() -> Vec<ProcessMemory> {
    // SAFETY: getpid has no preconditions.
    let own = unsafe { libc::getpid() };
    let (owner, started) = (responsible_pid(own), started_us(own));
    all_pids()
        .into_iter()
        .filter(|&pid| {
            // Started from a terminal, that terminal answers for this app and its helpers alike.
            // ponytail: another WebKit app opened later from the same terminal is counted too.
            pid == own
                || (process_path(pid).is_some_and(|p| p.contains("com.apple.WebKit."))
                    && responsible_pid(pid) == owner
                    && started_us(pid) >= started)
        })
        .filter_map(memory_of)
        .collect()
}

pub fn started_us(pid: i32) -> Option<u64> {
    orca_terminal_host::process_inspect::process_start_identity(pid as u32)
}

fn all_pids() -> Vec<i32> {
    // SAFETY: a null buffer asks only for the current count.
    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if count <= 0 {
        return Vec::new();
    }
    let mut pids = vec![0_i32; count as usize + 64];
    let bytes = std::mem::size_of_val(pids.as_slice()) as libc::c_int;
    // SAFETY: the buffer is `bytes` long and the kernel writes at most that much.
    let written = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
    pids.truncate(written.max(0) as usize);
    pids
}

fn process_path(pid: i32) -> Option<String> {
    let mut buffer = [0_u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: the kernel writes at most `buffer.len()` bytes.
    let len = unsafe { libc::proc_pidpath(pid, buffer.as_mut_ptr().cast(), buffer.len() as u32) };
    (len > 0).then(|| String::from_utf8_lossy(&buffer[..len as usize]).into_owned())
}

/// launchd starts WebKit's helpers, so the parent PID says nothing; macOS tracks the responsible app.
fn responsible_pid(pid: i32) -> Option<i32> {
    type ResponsiblePid = unsafe extern "C" fn(libc::pid_t) -> libc::pid_t;
    const NAME: &CStr = c"responsibility_get_pid_responsible_for_pid";
    // SAFETY: the name is NUL-terminated and RTLD_DEFAULT needs no open handle.
    let symbol = unsafe { libc::dlsym(libc::RTLD_DEFAULT, NAME.as_ptr()) };
    if symbol.is_null() {
        return None;
    }
    // SAFETY: the symbol has had this signature since macOS 10.14.
    let responsible = unsafe { std::mem::transmute::<*mut libc::c_void, ResponsiblePid>(symbol)(pid) };
    (responsible > 0).then_some(responsible)
}

fn memory_of(pid: i32) -> Option<ProcessMemory> {
    // SAFETY: rusage_info_v4 is a plain C struct valid when zero-initialized.
    let mut usage: libc::rusage_info_v4 = unsafe { std::mem::zeroed() };
    // SAFETY: the flavor matches the struct the pointer refers to.
    let rc = unsafe { libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V4, (&raw mut usage).cast()) };
    if rc != 0 {
        return None;
    }
    let path = process_path(pid)?;
    Some(ProcessMemory {
        pid,
        name: path.rsplit('/').next().unwrap_or(&path).to_string(),
        rss_bytes: usage.ri_resident_size,
        footprint_bytes: usage.ri_phys_footprint,
    })
}
