use std::ffi::c_void;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use super::{check_private, is_reparse, Ace};
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, LocalFree, ERROR_ACCESS_DENIED, ERROR_BROKEN_PIPE, ERROR_FILE_NOT_FOUND, ERROR_IO_PENDING,
    ERROR_PIPE_BUSY, ERROR_SHARING_VIOLATION, GENERIC_READ, GENERIC_WRITE, HANDLE, INVALID_HANDLE_VALUE, WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SetNamedSecurityInfoW, SDDL_REVISION_1,
    SE_FILE_OBJECT,
};
use windows_sys::Win32::Security::Cryptography::{BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG};
use windows_sys::Win32::Security::{
    GetSecurityDescriptorDacl, GetTokenInformation, TokenOwner, TokenUser, DACL_SECURITY_INFORMATION,
    PROTECTED_DACL_SECURITY_INFORMATION, TOKEN_INFORMATION_CLASS, TOKEN_QUERY,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, MoveFileExW, ReadFile, WriteFile, FILE_FLAG_OPEN_REPARSE_POINT, FILE_FLAG_OVERLAPPED,
    MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, OPEN_EXISTING, SECURITY_IDENTIFICATION,
    SECURITY_SQOS_PRESENT,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, Thread32First, Thread32Next, PROCESSENTRY32W,
    TH32CS_SNAPPROCESS, TH32CS_SNAPTHREAD, THREADENTRY32,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
    TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Pipes::{GetNamedPipeServerProcessId, WaitNamedPipeW};
use windows_sys::Win32::System::Threading::{
    CreateEventW, GetCurrentProcess, OpenProcess, OpenProcessToken, OpenThread, ResumeThread, WaitForSingleObject,
    CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW, CREATE_SUSPENDED, DETACHED_PROCESS, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_SYNCHRONIZE, THREAD_SUSPEND_RESUME,
};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const REPLACE_TIMEOUT: Duration = Duration::from_secs(2);

fn wide(text: impl AsRef<std::ffi::OsStr>) -> Vec<u16> {
    text.as_ref().encode_wide().chain([0]).collect()
}

/// A Win32 handle closed once.
#[derive(Debug)]
struct Owned(HANDLE);

// SAFETY: kernel handles are process-wide values that any thread may use.
unsafe impl Send for Owned {}
// SAFETY: see above; the calls made on them are thread-safe.
unsafe impl Sync for Owned {}

impl Owned {
    fn new(handle: HANDLE) -> io::Result<Self> {
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(handle))
    }
}

impl Drop for Owned {
    fn drop(&mut self) {
        // SAFETY: this owns the handle.
        unsafe { CloseHandle(self.0) };
    }
}

fn check(result: i32) -> io::Result<()> {
    if result == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// Whether a process exists, also one this user may not open.
pub fn is_process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    // SAFETY: the call has no preconditions; a valid handle is closed by `Owned`.
    match Owned::new(unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) }) {
        // A finished process stays openable while someone holds a handle, but it is signalled.
        // SAFETY: the handle is open.
        Ok(process) => unsafe { WaitForSingleObject(process.0, 0) == WAIT_TIMEOUT },
        Err(e) => e.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32),
    }
}

/// PID, parent and program name of every process.
pub(crate) fn processes() -> io::Result<Vec<(u32, u32, String)>> {
    // SAFETY: takes no pointers; the handle is closed by `Owned`.
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let snapshot = Owned(snapshot);
    let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
    let mut all = Vec::new();
    // SAFETY: the snapshot is open and `entry` has its size set.
    let mut more = unsafe { Process32FirstW(snapshot.0, &mut entry) } != 0;
    while more {
        let end = entry.szExeFile.iter().position(|c| *c == 0).unwrap_or(entry.szExeFile.len());
        all.push((entry.th32ProcessID, entry.th32ParentProcessID, String::from_utf16_lossy(&entry.szExeFile[..end])));
        // SAFETY: as above.
        more = unsafe { Process32NextW(snapshot.0, &mut entry) } != 0;
    }
    Ok(all)
}

pub(crate) fn random_bytes(buffer: &mut [u8]) {
    // SAFETY: the pointer and length describe one buffer; the algorithm is the system's own.
    let status = unsafe {
        BCryptGenRandom(ptr::null_mut(), buffer.as_mut_ptr(), buffer.len() as u32, BCRYPT_USE_SYSTEM_PREFERRED_RNG)
    };
    // Tokens made of zeros would let anyone in.
    assert!(status == 0, "BCryptGenRandom failed: {status:#x}");
}

// --- who may read what

/// The SID of the user a process runs as, in text form.
fn user_sid(process: HANDLE) -> io::Result<String> {
    token_sid(process, TokenUser)
}

#[cfg(test)]
pub(crate) fn current_user_sid() -> io::Result<String> {
    // SAFETY: the pseudo handle of this process is always valid.
    user_sid(unsafe { GetCurrentProcess() })
}

/// `TokenUser` or `TokenOwner`: both answers start with the pointer to their SID.
fn token_sid(process: HANDLE, what: TOKEN_INFORMATION_CLASS) -> io::Result<String> {
    let mut token = ptr::null_mut();
    // SAFETY: `process` is open and `token` is valid for writes.
    check(unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) })?;
    let token = Owned::new(token)?;
    let mut size = 0;
    // SAFETY: a null buffer asks only for the size.
    unsafe { GetTokenInformation(token.0, what, ptr::null_mut(), 0, &mut size) };
    // Words, because the answer starts with a pointer.
    let mut buffer = vec![0_usize; (size as usize).div_ceil(size_of::<usize>()).max(1)];
    // SAFETY: the buffer is aligned and at least `size` bytes long.
    check(unsafe { GetTokenInformation(token.0, what, buffer.as_mut_ptr().cast(), size, &mut size) })?;
    // SAFETY: the SID lies in the buffer, which outlives this conversion.
    unsafe { sid_string(*buffer.as_ptr().cast::<*mut c_void>()) }
}

unsafe fn sid_string(sid: *mut c_void) -> io::Result<String> {
    let mut text = ptr::null_mut();
    // SAFETY: the caller keeps the SID alive.
    check(unsafe { ConvertSidToStringSidW(sid, &mut text) })?;
    // SAFETY: `text` is NUL-terminated and was allocated for us, so it is read once and freed once.
    unsafe {
        let length = (0..).take_while(|&i| *text.add(i) != 0).count();
        let sid = String::from_utf16_lossy(std::slice::from_raw_parts(text, length));
        LocalFree(text.cast());
        Ok(sid)
    }
}

/// Refuses a folder that anybody else owns or can reach; `check_private` has the rule.
pub(crate) fn check_account_owner(path: &Path) -> io::Result<()> {
    use windows_sys::Win32::Security::{
        Authorization::GetNamedSecurityInfoW, GetAce, ACCESS_ALLOWED_ACE, ACE_HEADER, OWNER_SECURITY_INFORMATION,
    };
    let (mut owner, mut acl, mut descriptor) = (ptr::null_mut(), ptr::null_mut(), ptr::null_mut());
    // SAFETY: the name is terminated and all output pointers are valid.
    let code = unsafe {
        GetNamedSecurityInfoW(
            wide(path).as_ptr(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            ptr::null_mut(),
            &mut acl,
            ptr::null_mut(),
            &mut descriptor,
        )
    };
    if code != 0 {
        return Err(io::Error::from_raw_os_error(code as i32));
    }
    // SAFETY: the security descriptor owns the SID and ACL until LocalFree after the closure.
    let result = unsafe {
        (|| {
            if owner.is_null() {
                return Err(io::Error::other("it has no owner"));
            }
            let mut aces = Vec::new();
            for i in 0..if acl.is_null() { 0 } else { (*acl).AceCount } {
                let mut raw = ptr::null_mut();
                check(GetAce(acl, i.into(), &mut raw))?;
                aces.push(match (*raw.cast::<ACE_HEADER>()).AceType {
                    0 => {
                        let ace = raw.cast::<ACCESS_ALLOWED_ACE>();
                        Ace::Allow { sid: sid_string(ptr::addr_of_mut!((*ace).SidStart).cast())?, mask: (*ace).Mask }
                    }
                    1 => Ace::Deny,
                    kind => Ace::Other(kind),
                });
            }
            let me = GetCurrentProcess();
            let aces = (!acl.is_null()).then_some(aces.as_slice());
            check_private(&user_sid(me)?, &token_sid(me, TokenOwner)?, &sid_string(owner)?, aces).map_err(io::Error::other)
        })()
    };
    // SAFETY: this was allocated by GetNamedSecurityInfoW.
    unsafe { LocalFree(descriptor) };
    result
}

/// Replaces the access list with one entry for this user and stops inheriting from the parent.
fn owner_only(path: &Path, inherited_by_children: bool) -> io::Result<()> {
    // SAFETY: the pseudo handle of this process is always valid.
    let sid = user_sid(unsafe { GetCurrentProcess() })?;
    let flags = if inherited_by_children { "OICI" } else { "" };
    let sddl = wide(format!("D:P(A;{flags};FA;;;{sid})"));
    let mut descriptor = ptr::null_mut();
    // SAFETY: the text is NUL-terminated and `descriptor` is valid for writes.
    check(unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(), SDDL_REVISION_1, &mut descriptor, ptr::null_mut(),
        )
    })?;
    let (mut present, mut acl, mut defaulted) = (0, ptr::null_mut(), 0);
    let name = wide(path);
    // SAFETY: the descriptor stays allocated until LocalFree below; `acl` points into it.
    unsafe {
        let read = check(GetSecurityDescriptorDacl(descriptor, &mut present, &mut acl, &mut defaulted));
        let code = SetNamedSecurityInfoW(
            name.as_ptr(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            ptr::null_mut(), ptr::null_mut(), acl, ptr::null_mut(),
        );
        LocalFree(descriptor);
        read?;
        if code == 0 { Ok(()) } else { Err(io::Error::from_raw_os_error(code as i32)) }
    }
}

/// Opens a file and leaves access only to this user.
pub fn open_private(options: &mut OpenOptions, path: &Path) -> io::Result<File> {
    let file = options.open(path)?;
    owner_only(path, false)?;
    Ok(file)
}

pub(crate) fn make_private_file(path: &Path) -> io::Result<()> {
    if !path.exists() {
        return Err(io::ErrorKind::NotFound.into());
    }
    owner_only(path, false)
}

/// Tokens live here, so an existing folder must be a real one and closed to everyone else.
pub(crate) fn make_private_dir(dir: &Path) -> io::Result<()> {
    if is_link(dir) || !dir.is_dir() {
        return Err(io::Error::other("not a folder of this user"));
    }
    owner_only(dir, true)
}

pub fn create_private_dir(dir: &Path) -> io::Result<()> {
    if dir.is_dir() {
        return Ok(());
    }
    fs::create_dir_all(dir)?;
    owner_only(dir, true)
}

fn is_reparse_point(meta: &fs::Metadata) -> bool {
    is_reparse(meta.file_attributes())
}

/// Symlinks; on Windows every reparse point, junctions included.
pub fn is_link(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| is_reparse_point(&m))
}

/// Opens a file for reading unless its last component is a link.
pub(crate) fn open_no_follow(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new().read(true).custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).open(path)?;
    if is_reparse_point(&file.metadata()?) {
        return Err(io::Error::other("refusing a link"));
    }
    Ok(file)
}

/// What a new version of this file should keep.
pub(crate) fn permissions(path: &Path) -> Option<fs::Permissions> {
    fs::metadata(path).ok().map(|m| m.permissions())
}

/// The full path in the form every program understands: `cmd.exe` and Git refuse the `\\?\` one.
pub fn canonicalize(path: &Path) -> io::Result<PathBuf> {
    let full = fs::canonicalize(path)?;
    Ok(super::plain_path(&full.to_string_lossy()).map_or(full, PathBuf::from))
}

/// A script for the system's shell. `cmd.exe /C` reads one line only, so the script is a private file
/// that is deleted with this value.
pub(crate) struct Script(PathBuf);

impl Script {
    pub fn new(script: &str) -> io::Result<Self> {
        let path = std::env::temp_dir().join(format!("orca-lite-{}.cmd", crate::random_hex(16)));
        let lines = script.lines().collect::<Vec<_>>().join("\r\n");
        crate::write_new_secret(&path, &format!("@echo off\r\nchcp 65001 >nul\r\n{lines}\r\n"))?;
        Ok(Self(path))
    }

    /// Windows never mixes the two outputs, so this is the same.
    pub fn separate(script: &str) -> io::Result<Self> {
        Self::new(script)
    }

    pub fn program(&self) -> String {
        std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".into())
    }

    pub fn arguments(&self, command: &mut Command) {
        // With /S the outer quotes go and the inner ones stay, whatever the folder is called.
        command.raw_arg(format!("/D /S /C \"\"{}\"\"", self.0.display()));
    }
}

impl Drop for Script {
    fn drop(&mut self) {
        if let Err(e) = fs::remove_file(&self.0) {
            crate::log::log("warn", "script_file_left", serde_json::json!({ "error": e.to_string() }));
        }
    }
}

/// A virus scanner or a reader can hold the target for a moment, so this tries again for a while.
pub(crate) fn replace_file(from: &Path, to: &Path) -> io::Result<()> {
    let (from, to) = (wide(from), wide(to));
    let deadline = Instant::now() + REPLACE_TIMEOUT;
    loop {
        // SAFETY: both names are NUL-terminated.
        let done = unsafe {
            MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)
        };
        let Err(e) = check(done) else { return Ok(()) };
        let busy = [ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION].map(|c| Some(c as i32)).contains(&e.raw_os_error());
        if !busy || Instant::now() > deadline {
            return Err(e);
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

pub(crate) fn link(target: &Path, at: &Path) -> io::Result<()> {
    const PRIVILEGE_NOT_HELD: i32 = 1314;
    let made = if target.is_dir() {
        std::os::windows::fs::symlink_dir(target, at)
    } else {
        std::os::windows::fs::symlink_file(target, at)
    };
    made.map_err(|e| match e.raw_os_error() {
        Some(PRIVILEGE_NOT_HELD) => io::Error::other(
            "Windows refused to create a link. Turn on Developer Mode in Settings > System > For developers, or list the path under copy_paths instead",
        ),
        _ => e,
    })
}

// --- local time

/// C's broken-down time, as the Windows runtime lays it out.
#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct tm {
    pub tm_sec: i32,
    pub tm_min: i32,
    pub tm_hour: i32,
    pub tm_mday: i32,
    pub tm_mon: i32,
    pub tm_year: i32,
    pub tm_wday: i32,
    pub tm_yday: i32,
    pub tm_isdst: i32,
}

extern "C" {
    fn _localtime64_s(out: *mut tm, seconds: *const i64) -> i32;
    fn _mktime64(parts: *mut tm) -> i64;
    fn _mkgmtime64(parts: *mut tm) -> i64;
}

pub fn local_time(seconds: i64) -> tm {
    let mut out = empty_time();
    // SAFETY: both pointers are valid.
    unsafe { _localtime64_s(&mut out, &seconds) };
    out
}

pub fn empty_time() -> tm {
    tm::default()
}

/// Seconds since 1970 of a local time; puts values that are out of range in order.
pub fn mktime(parts: &mut tm) -> i64 {
    // SAFETY: `parts` is valid; _mktime64 normalizes it.
    unsafe { _mktime64(parts) }
}

/// The same for a time in UTC.
pub fn timegm(parts: &mut tm) -> i64 {
    // SAFETY: `parts` is valid; _mkgmtime64 normalizes it.
    unsafe { _mkgmtime64(parts) }
}

// --- processes

/// A child and everything it starts, in one job. The job ends with its last handle, so nothing the
/// child left behind outlives this value.
#[derive(Debug, Clone)]
pub struct ProcessTree(Arc<Owned>);

impl ProcessTree {
    pub fn spawn(command: &mut Command) -> io::Result<(Child, Self)> {
        let mut child = command.creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW).spawn()?;
        match Self::adopt(std::os::windows::io::AsRawHandle::as_raw_handle(&child), child.id()) {
            Ok(tree) => Ok((child, tree)),
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                Err(e)
            }
        }
    }

    pub(crate) fn spawn_async(command: &mut tokio::process::Command) -> io::Result<(tokio::process::Child, Self)> {
        let mut child = command.creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW).spawn()?;
        let adopted = match (child.raw_handle(), child.id()) {
            (Some(handle), Some(pid)) => Self::adopt(handle, pid),
            _ => Err(io::Error::other("the program ended before it started")),
        };
        match adopted {
            Ok(tree) => Ok((child, tree)),
            Err(e) => {
                let _ = child.start_kill();
                Err(e)
            }
        }
    }

    /// The child starts suspended, so it cannot start anything before it is in the job.
    fn adopt(process: *mut c_void, pid: u32) -> io::Result<Self> {
        // SAFETY: an unnamed job with default security.
        let job = Owned::new(unsafe { CreateJobObjectW(ptr::null(), ptr::null()) })?;
        // SAFETY: the struct is plain data valid when zero-initialized.
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: the class matches the struct, whose size is given.
        check(unsafe {
            SetInformationJobObject(
                job.0, JobObjectExtendedLimitInformation, (&raw const limits).cast(), size_of_val(&limits) as u32,
            )
        })?;
        // SAFETY: both handles are open.
        check(unsafe { AssignProcessToJobObject(job.0, process) })?;
        resume(pid)?;
        Ok(Self(Arc::new(job)))
    }

    /// Windows has no signal that a program without a window could answer, so this ends them too.
    pub fn terminate(&self) {
        self.kill();
    }

    pub fn kill(&self) -> bool {
        // SAFETY: the job is open.
        unsafe { TerminateJobObject(self.0 .0, 1) != 0 }
    }
}

/// The standard library closes the handle of the first thread, so it has to be looked up.
fn resume(pid: u32) -> io::Result<()> {
    // SAFETY: the call has no preconditions.
    let threads = Owned::new(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) })?;
    // SAFETY: the struct is plain data valid when zero-initialized.
    let mut entry: THREADENTRY32 = unsafe { std::mem::zeroed() };
    entry.dwSize = size_of::<THREADENTRY32>() as u32;
    let mut resumed = false;
    // SAFETY: the snapshot is open and `entry` carries its size.
    let mut more = unsafe { Thread32First(threads.0, &mut entry) };
    while more != 0 {
        if entry.th32OwnerProcessID == pid {
            // SAFETY: the call has no preconditions.
            let thread = Owned::new(unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) })?;
            // SAFETY: the thread is open.
            resumed |= unsafe { ResumeThread(thread.0) } != u32::MAX;
        }
        // SAFETY: as above.
        more = unsafe { Thread32Next(threads.0, &mut entry) };
    }
    if resumed { Ok(()) } else { Err(io::Error::other("the new program has no thread to resume")) }
}

/// Whether a child has ended. A handle, unlike a PID, never comes to mean another process.
pub(crate) fn has_exited(child: &mut Child) -> bool {
    matches!(child.try_wait(), Ok(Some(_)))
}

/// Without this a console window flashes up for every program the app starts.
pub fn hide_window(command: &mut Command) {
    command.creation_flags(CREATE_NO_WINDOW);
}

/// Starts a program that outlives this one and its console.
pub(crate) fn detach(command: &mut Command) {
    command.creation_flags(CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS | CREATE_NO_WINDOW);
}

// --- the daemon's pipe

struct Pipe {
    handle: Owned,
    cancelled: AtomicBool,
}

impl Pipe {
    /// Runs one overlapped call to its end. Each side has its own event, so a waiting read never
    /// holds up a write.
    fn transfer(&self, event: &Owned, start: impl FnOnce(HANDLE, *mut OVERLAPPED) -> i32) -> io::Result<usize> {
        if self.cancelled.load(Ordering::SeqCst) {
            return Ok(0);
        }
        // SAFETY: the struct is plain data valid when zero-initialized.
        let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
        overlapped.hEvent = event.0;
        if start(self.handle.0, &mut overlapped) == 0 {
            // SAFETY: reads the error of the call above.
            match unsafe { GetLastError() } {
                ERROR_IO_PENDING => {}
                ERROR_BROKEN_PIPE => return Ok(0),
                code => return Err(io::Error::from_raw_os_error(code as i32)),
            }
        }
        // `cancel` may have run between the check above and the start.
        if self.cancelled.load(Ordering::SeqCst) {
            // SAFETY: the operation belongs to this handle and `overlapped` is still alive.
            unsafe { CancelIoEx(self.handle.0, &overlapped) };
        }
        let mut count = 0;
        // SAFETY: waits until the kernel is done with `overlapped` and the caller's buffer.
        match check(unsafe { GetOverlappedResult(self.handle.0, &overlapped, &mut count, 1) }) {
            Ok(()) => Ok(count as usize),
            Err(e) if e.raw_os_error() == Some(ERROR_BROKEN_PIPE as i32) || self.cancelled.load(Ordering::SeqCst) => Ok(0),
            Err(e) => Err(e),
        }
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        // SAFETY: the handle is open; a null pointer means every operation on it.
        unsafe { CancelIoEx(self.handle.0, ptr::null()) };
    }
}

struct Half {
    pipe: Arc<Pipe>,
    event: Owned,
}

impl Half {
    fn new(pipe: &Arc<Pipe>) -> io::Result<Self> {
        // SAFETY: an unnamed manual-reset event.
        let event = Owned::new(unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) })?;
        Ok(Self { pipe: Arc::clone(pipe), event })
    }
}

impl Read for Half {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let size = buffer.len().min(u32::MAX as usize) as u32;
        self.pipe.transfer(&self.event, |handle, overlapped| {
            // SAFETY: `transfer` waits for the end of the operation, so the buffer outlives it.
            unsafe { ReadFile(handle, buffer.as_mut_ptr(), size, ptr::null_mut(), overlapped) }
        })
    }
}

impl Write for Half {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        let size = buffer.len().min(u32::MAX as usize) as u32;
        self.pipe.transfer(&self.event, |handle, overlapped| {
            // SAFETY: as for reading.
            unsafe { WriteFile(handle, buffer.as_ptr(), size, ptr::null_mut(), overlapped) }
        })
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// One end of a connection to the daemon. Reading and writing work at the same time.
pub(crate) struct PlatformClient {
    pub reader: Box<dyn Read + Send>,
    pub writer: Box<dyn Write + Send>,
    /// Ends the connection and with it a read that is waiting.
    pub cancel: Box<dyn Fn() + Send + Sync>,
}

impl PlatformClient {
    /// `Ok(None)` when nobody listens there.
    pub fn connect(endpoint: &str) -> io::Result<Option<Self>> {
        let name = wide(endpoint);
        let deadline = Instant::now() + CONNECT_TIMEOUT;
        let handle = loop {
            // The daemon may learn who calls, but not act in the caller's name.
            // SAFETY: the name is NUL-terminated.
            let opened = Owned::new(unsafe {
                CreateFileW(
                    name.as_ptr(), GENERIC_READ | GENERIC_WRITE, 0, ptr::null(), OPEN_EXISTING,
                    FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, ptr::null_mut(),
                )
            });
            match opened {
                Ok(handle) => break handle,
                Err(e) if e.raw_os_error() == Some(ERROR_FILE_NOT_FOUND as i32) => return Ok(None),
                Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) && Instant::now() < deadline => {
                    // SAFETY: as above. Whatever it answers, the loop tries again until the deadline.
                    unsafe { WaitNamedPipeW(name.as_ptr(), 100) };
                }
                Err(e) => return Err(e),
            }
        };
        if !served_by_this_user(&handle)? {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "it belongs to another user"));
        }
        let pipe = Arc::new(Pipe { handle, cancelled: AtomicBool::new(false) });
        Ok(Some(Self {
            reader: Box::new(Half::new(&pipe)?),
            writer: Box::new(Half::new(&pipe)?),
            cancel: Box::new(move || pipe.cancel()),
        }))
    }
}

/// Another user could have taken the name first, and the token must not go to them.
fn served_by_this_user(pipe: &Owned) -> io::Result<bool> {
    let mut pid = 0;
    // SAFETY: the pipe is open and `pid` is valid for writes.
    check(unsafe { GetNamedPipeServerProcessId(pipe.0, &mut pid) })?;
    // SAFETY: the call has no preconditions.
    let server = Owned::new(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) })?;
    // SAFETY: the pseudo handle of this process is always valid.
    Ok(user_sid(server.0)? == user_sid(unsafe { GetCurrentProcess() })?)
}

pub(crate) fn browser_pipe(endpoint: &str, first: bool) -> io::Result<tokio::net::windows::named_pipe::NamedPipeServer> {
    use tokio::net::windows::named_pipe::ServerOptions;
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;

    // SAFETY: the pseudo handle is valid for the lifetime of this process.
    let sid = user_sid(unsafe { GetCurrentProcess() })?;
    let sddl = wide(format!("D:P(A;;GA;;;{sid})"));
    let mut descriptor = ptr::null_mut();
    // SAFETY: the descriptor stays alive through pipe creation and is freed once afterwards.
    unsafe {
        check(ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(), SDDL_REVISION_1, &mut descriptor, ptr::null_mut(),
        ))?;
        let mut attrs = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor,
            bInheritHandle: 0,
        };
        let result = ServerOptions::new()
            .reject_remote_clients(true)
            .first_pipe_instance(first)
            .create_with_security_attributes_raw(endpoint, (&raw mut attrs).cast());
        LocalFree(descriptor);
        result
    }
}
