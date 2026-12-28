use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::net::Shutdown;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};

pub use libc::tm;

/// Whether a process exists, also one this user may not signal.
pub fn is_process_alive(pid: u32) -> bool {
    let Ok(pid @ 1..) = i32::try_from(pid) else { return false };
    // SAFETY: signal 0 only checks that the process exists.
    let reachable = unsafe { libc::kill(pid, 0) } == 0;
    reachable || io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

pub(crate) fn random_bytes(buffer: &mut [u8]) {
    // SAFETY: the pointer and length describe one buffer; arc4random_buf always fills it and cannot fail.
    unsafe { libc::arc4random_buf(buffer.as_mut_ptr().cast(), buffer.len()) };
}

/// Opens a file that only its owner can read when this creates it.
pub fn open_private(options: &mut OpenOptions, path: &Path) -> io::Result<File> {
    options.mode(0o600).open(path)
}

pub(crate) fn make_private_file(path: &Path) -> io::Result<()> {
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
}

/// Sockets and tokens live here, so an existing folder must be ours and closed to everyone else.
pub(crate) fn make_private_dir(dir: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(dir)?;
    // SAFETY: getuid has no preconditions.
    if !meta.is_dir() || meta.uid() != unsafe { libc::getuid() } {
        return Err(io::Error::other("not a folder of this user"));
    }
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
}

pub fn create_private_dir(dir: &Path) -> io::Result<()> {
    fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)
}

/// Symlinks; on Windows every reparse point, junctions included.
pub fn is_link(path: &Path) -> bool {
    path.is_symlink()
}

/// Opens a file for reading unless its last component is a link.
pub(crate) fn open_no_follow(path: &Path) -> io::Result<File> {
    OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(path)
}

/// What a new version of this file should keep; never a set-user-ID bit.
pub(crate) fn permissions(path: &Path) -> Option<fs::Permissions> {
    fs::metadata(path).ok().map(|m| fs::Permissions::from_mode(m.permissions().mode() & 0o777))
}

pub fn canonicalize(path: &Path) -> io::Result<PathBuf> {
    fs::canonicalize(path)
}

/// A script for the system's shell.
pub(crate) struct Script(String);

impl Script {
    /// Errors come out between the other output, in the order they were written.
    pub fn new(script: &str) -> io::Result<Self> {
        Ok(Self(format!("exec 2>&1\n{script}")))
    }

    /// Errors stay on stderr.
    pub fn separate(script: &str) -> io::Result<Self> {
        Ok(Self(script.into()))
    }

    pub fn program(&self) -> &str {
        "/bin/sh"
    }

    pub fn arguments(&self, command: &mut Command) {
        command.args(["-c", &self.0]);
    }
}

pub(crate) fn replace_file(from: &Path, to: &Path) -> io::Result<()> {
    fs::rename(from, to)
}

pub(crate) fn link(target: &Path, at: &Path) -> io::Result<()> {
    std::os::unix::fs::symlink(target, at)
}

pub fn local_time(seconds: i64) -> tm {
    let mut out = empty_time();
    // SAFETY: both pointers are valid.
    unsafe { libc::localtime_r(&seconds, &mut out) };
    out
}

pub fn empty_time() -> tm {
    // SAFETY: tm is a plain C struct valid when zero-initialized.
    unsafe { std::mem::zeroed() }
}

/// Seconds since 1970 of a local time; puts values that are out of range in order.
pub fn mktime(parts: &mut tm) -> i64 {
    // SAFETY: `parts` is valid; mktime normalizes it.
    unsafe { libc::mktime(parts) }
}

/// The same for a time in UTC.
pub fn timegm(parts: &mut tm) -> i64 {
    // SAFETY: `parts` is valid; timegm normalizes it.
    unsafe { libc::timegm(parts) }
}

/// A child and everything it starts, as one process group.
#[derive(Debug, Clone)]
pub struct ProcessTree(i32);

impl ProcessTree {
    pub fn spawn(command: &mut Command) -> io::Result<(Child, Self)> {
        let child = command.process_group(0).spawn()?;
        let tree = Self(child.id() as i32);
        Ok((child, tree))
    }

    pub(crate) fn spawn_async(command: &mut tokio::process::Command) -> io::Result<(tokio::process::Child, Self)> {
        let child = command.process_group(0).spawn()?;
        let tree = Self(child.id().unwrap_or(0) as i32);
        Ok((child, tree))
    }

    /// Asks the programs to end; they may ignore it.
    pub fn terminate(&self) {
        self.signal(libc::SIGTERM);
    }

    /// Ends them now. Call it before the child is collected: after that its group can be someone else's.
    pub fn kill(&self) -> bool {
        self.signal(libc::SIGKILL)
    }

    fn signal(&self, signal: i32) -> bool {
        // SAFETY: the child was started as the leader of its own process group.
        self.0 > 1 && unsafe { libc::kill(-self.0, signal) } == 0
    }
}

/// Whether a child has ended. It stays uncollected, so its group can still be killed safely.
pub(crate) fn has_exited(child: &mut Child) -> bool {
    // SAFETY: siginfo_t is a plain C struct valid when zero-initialized.
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    // SAFETY: `info` is valid for writes and the child was not collected yet.
    let result = unsafe { libc::waitid(libc::P_PID, child.id(), &mut info, libc::WEXITED | libc::WNOHANG | libc::WNOWAIT) };
    // Without a change the call succeeds and leaves the struct empty.
    result == 0 && info.si_signo != 0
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
        let stream = match UnixStream::connect(endpoint) {
            Ok(stream) => stream,
            Err(e) if matches!(e.kind(), io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused) => return Ok(None),
            Err(e) => return Err(e),
        };
        if !crate::same_user(&stream) {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "it belongs to another user"));
        }
        let (reader, writer) = (stream.try_clone()?, stream.try_clone()?);
        Ok(Some(Self {
            reader: Box::new(reader),
            writer: Box::new(writer),
            cancel: Box::new(move || {
                let _ = stream.shutdown(Shutdown::Both);
            }),
        }))
    }
}

/// Only Windows opens a console window for a program that has none.
pub fn hide_window(_: &mut Command) {}

/// Starts a program that outlives this one and its terminal.
pub(crate) fn detach(command: &mut Command) {
    // SAFETY: setsid is async-signal-safe.
    unsafe {
        command.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
}
