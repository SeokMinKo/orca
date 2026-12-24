use super::ProcessMemory;
use std::collections::HashSet;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use windows_sys::Win32::Foundation::{FILETIME, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX};
use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

fn owned(handle: HANDLE) -> Option<OwnedHandle> {
    // SAFETY: a valid handle that the caller was just given, so nobody else closes it.
    (!handle.is_null() && handle != INVALID_HANDLE_VALUE).then(|| unsafe { OwnedHandle::from_raw_handle(handle) })
}

fn open(pid: i32) -> Option<OwnedHandle> {
    // SAFETY: the call has no preconditions.
    owned(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid as u32) })
}

/// Microseconds since 1970.
pub fn started_us(pid: i32) -> Option<u64> {
    const EPOCH_DIFFERENCE: u64 = 116_444_736_000_000_000;
    let process = open(pid)?;
    let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
    // SAFETY: the handle is open and every pointer is valid for writes.
    let known = unsafe { GetProcessTimes(process.as_raw_handle(), &mut created, &mut exited, &mut kernel, &mut user) };
    let ticks = u64::from(created.dwHighDateTime) << 32 | u64::from(created.dwLowDateTime);
    (known != 0).then(|| ticks.saturating_sub(EPOCH_DIFFERENCE) / 10)
}

/// This process plus the WebView2 processes below it.
pub fn own_processes() -> Vec<ProcessMemory> {
    let own = std::process::id();
    let all = all_processes();
    let mut family = HashSet::from([own]);
    // A child can be listed before its parent, so look again until nothing is added.
    loop {
        let before = family.len();
        for (pid, parent, name) in &all {
            if family.contains(parent) && name.eq_ignore_ascii_case("msedgewebview2.exe") {
                family.insert(*pid);
            }
        }
        if family.len() == before {
            break;
        }
    }
    all.into_iter().filter(|(pid, ..)| family.contains(pid)).filter_map(|(pid, _, name)| memory_of(pid as i32, name)).collect()
}

/// PID, parent and program name of every process.
fn all_processes() -> Vec<(u32, u32, String)> {
    let mut all = Vec::new();
    // SAFETY: the call has no preconditions.
    let Some(snapshot) = owned(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else { return all };
    // SAFETY: the struct is plain data valid when zero-initialized.
    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
    // SAFETY: the snapshot is open and `entry` carries its size.
    let mut more = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) };
    while more != 0 {
        let name = entry.szExeFile.split(|c| *c == 0).next().unwrap_or_default();
        all.push((entry.th32ProcessID, entry.th32ParentProcessID, String::from_utf16_lossy(name)));
        // SAFETY: as above.
        more = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) };
    }
    all
}

fn memory_of(pid: i32, name: String) -> Option<ProcessMemory> {
    let process = open(pid)?;
    // SAFETY: the struct is plain data valid when zero-initialized.
    let mut memory: PROCESS_MEMORY_COUNTERS_EX = unsafe { std::mem::zeroed() };
    let size = size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
    // SAFETY: the longer struct starts with the one the call expects, and its size is given.
    let known = unsafe {
        K32GetProcessMemoryInfo(process.as_raw_handle(), (&raw mut memory).cast::<PROCESS_MEMORY_COUNTERS>(), size)
    };
    (known != 0).then_some(ProcessMemory {
        pid,
        name,
        rss_bytes: memory.WorkingSetSize as u64,
        footprint_bytes: memory.PrivateUsage as u64,
    })
}
