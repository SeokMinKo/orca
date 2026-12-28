//! Which local TCP ports the programs of a worktree or a terminal listen on. Read from the system when
//! somebody asks and never in between; addresses are not looked up.

use crate::config::Config;
use crate::daemon_proto::{Client, Role, TerminalInfo};
use crate::git::Workspaces;
use crate::storage::Db;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};
use std::net::IpAddr;
use std::path::{Path, PathBuf};

type Res<T> = Result<T, String>;

struct Process {
    pid: u32,
    parent: u32,
    name: String,
    /// None when the system does not tell it to this user.
    cwd: Option<PathBuf>,
}

/// The listening sockets of a process, or None when they may not be read.
type Sockets = HashMap<u32, Option<BTreeSet<(IpAddr, u16)>>>;

#[derive(Default)]
struct Scope {
    /// Registered worktrees.
    roots: Vec<PathBuf>,
    /// PID and folder of each live terminal by its id.
    terminals: HashMap<u32, (u32, PathBuf)>,
    /// The app and the daemon: what they started is managed, they themselves are not.
    owners: Vec<u32>,
}

struct Place {
    worktree: Option<PathBuf>,
    terminal: Option<u32>,
}

impl Scope {
    fn worktree(&self, path: &Path) -> Option<PathBuf> {
        self.roots.iter().filter(|root| path.starts_with(root)).max_by_key(|root| root.components().count()).cloned()
    }

    /// Where a process belongs, or None if it is nobody's here.
    fn place(&self, process: &Process, parents: &HashMap<u32, u32>) -> Option<Place> {
        let (mut terminal, mut managed) = (None, false);
        let mut pid = process.pid;
        // A PID that was given out again could make a circle.
        for _ in 0..256 {
            terminal = terminal.or_else(|| self.terminals.iter().find(|(_, (of, _))| *of == pid).map(|(id, _)| *id));
            managed |= pid != process.pid && self.owners.contains(&pid);
            match parents.get(&pid) {
                Some(parent) if *parent > 1 && *parent != pid => pid = *parent,
                _ => break,
            }
        }
        if self.owners.contains(&process.pid) {
            return None;
        }
        let own = process.cwd.as_deref().and_then(|cwd| self.worktree(cwd));
        let worktree = own.or_else(|| self.worktree(&self.terminals.get(&terminal?)?.1));
        (worktree.is_some() || terminal.is_some() || managed).then_some(Place { worktree, terminal })
    }

    fn report(&self, processes: &[Process], only: Option<&Path>, sockets: impl FnOnce(&[u32]) -> Res<Sockets>) -> Res<Value> {
        let parents: HashMap<u32, u32> = processes.iter().map(|p| (p.pid, p.parent)).collect();
        let mut hidden = 0;
        let mut inside = Vec::new();
        for process in processes {
            match self.place(process, &parents) {
                Some(place) if only.is_none_or(|root| place.worktree.as_deref() == Some(root)) => inside.push((process, place)),
                None if process.cwd.is_none() && !self.owners.contains(&process.pid) => hidden += 1,
                _ => {}
            }
        }
        let sockets = sockets(&inside.iter().map(|(p, _)| p.pid).collect::<Vec<_>>())?;
        let (mut ports, mut unreadable) = (Vec::new(), Vec::new());
        for (process, place) in &inside {
            match sockets.get(&process.pid) {
                Some(Some(found)) => ports.extend(found.iter().map(|(address, port)| json!({
                    "address": address.to_string(), "port": port, "pid": process.pid, "process": process.name,
                    "worktree": place.worktree, "terminal": place.terminal,
                }))),
                Some(None) => unreadable.push(json!({
                    "pid": process.pid, "process": process.name, "worktree": place.worktree, "terminal": place.terminal,
                })),
                None => {}
            }
        }
        ports.sort_by_key(|p| (p["port"].as_u64(), p["address"].to_string(), p["pid"].as_u64()));
        // `hidden`: processes whose folder is not readable, so nobody can say whether they belong here.
        Ok(json!({ "ports": ports, "unreadable": unreadable, "hidden": hidden }))
    }
}

/// The ports of one registered worktree, or of everything that is managed here.
pub async fn list(config: &Config, db: &Db, worktree: Option<&str>) -> Res<Value> {
    let workspaces = Workspaces::default();
    let only = match worktree {
        Some(path) => Some(workspaces.authorize(db, path).await?),
        None => None,
    };
    let mut scope = Scope { roots: workspaces.roots(db).await?, ..Scope::default() };
    scope.owners.extend(crate::sidecars::app_pid(config).filter(|pid| crate::platform::is_process_alive(*pid)));
    // Without the daemon's answer the folders still tell which worktree a program belongs to.
    let daemon = add_terminals(config, &mut scope);
    if let Err(error) = &daemon {
        crate::log::log("warn", "ports_without_terminals", json!({ "error": error }));
    }
    let mut result = scope.report(&system::processes()?, only.as_deref(), system::sockets)?;
    result["worktree"] = json!(only);
    result["daemonError"] = json!(daemon.err());
    // Windows does not tell the folder of another process, so there only the process tree counts.
    result["byFolder"] = json!(cfg!(target_os = "macos"));
    Ok(result)
}

fn add_terminals(config: &Config, scope: &mut Scope) -> Res<()> {
    let Some(client) = Client::connect(config, Role::Cli, |_| {})? else { return Ok(()) };
    scope.owners.push(client.call_as::<crate::daemon_proto::Status>("status", json!({}))?.pid);
    let live = client.call_as::<Vec<TerminalInfo>>("pty_list", json!({}))?.into_iter().filter(|t| t.exit.is_none());
    scope.terminals.extend(live.map(|t| (t.id, (t.pid, t.cwd.into()))));
    Ok(())
}

#[cfg(target_os = "macos")]
mod system {
    use super::*;
    use std::ffi::CStr;
    use std::io::Error;
    use std::mem::{size_of, zeroed};
    use std::net::{Ipv4Addr, Ipv6Addr};
    use std::os::unix::ffi::OsStrExt;

    /// One `proc_pidinfo` answer; None when the system refuses it or the process is gone.
    fn info<T>(pid: u32, flavor: libc::c_int) -> Option<T> {
        // SAFETY: only used with the plain C structs of `proc_info.h`, for which zero is a valid value.
        let mut value: T = unsafe { zeroed() };
        let size = size_of::<T>() as libc::c_int;
        // SAFETY: the system writes at most `size` bytes to `value`.
        let got = unsafe { libc::proc_pidinfo(pid as libc::c_int, flavor, 0, (&mut value as *mut T).cast(), size) };
        (got == size).then_some(value)
    }

    pub fn processes() -> Res<Vec<Process>> {
        let mut pids = vec![0 as libc::pid_t; 1024];
        let count = loop {
            let size = std::mem::size_of_val(pids.as_slice()) as libc::c_int;
            // SAFETY: the system writes at most `size` bytes to the buffer.
            let count = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), size) };
            if count <= 0 {
                return Err(format!("Could not list the processes: {}", Error::last_os_error()));
            }
            if (count as usize) < pids.len() {
                break count as usize;
            }
            pids.resize(pids.len() * 2, 0);
        };
        Ok(pids[..count].iter().filter(|pid| **pid > 0).filter_map(|pid| process(*pid as u32)).collect())
    }

    fn process(pid: u32) -> Option<Process> {
        let short: libc::proc_bsdshortinfo = info(pid, libc::PROC_PIDT_SHORTBSDINFO)?;
        let mut name = [0_u8; 256];
        // SAFETY: the system writes at most the given number of bytes to `name`.
        let length = unsafe { libc::proc_name(pid as libc::c_int, name.as_mut_ptr().cast(), name.len() as u32) };
        let name = if length > 0 {
            String::from_utf8_lossy(&name[..length as usize]).into_owned()
        } else {
            let bytes: Vec<u8> = short.pbsi_comm.iter().map(|c| *c as u8).take_while(|b| *b != 0).collect();
            String::from_utf8_lossy(&bytes).into_owned()
        };
        let cwd = info::<libc::proc_vnodepathinfo>(pid, libc::PROC_PIDVNODEPATHINFO).map(|paths| {
            // SAFETY: the system ends the path with a zero, and the struct started as zeros.
            let path = unsafe { CStr::from_ptr(paths.pvi_cdir.vip_path.as_ptr().cast()) };
            PathBuf::from(std::ffi::OsStr::from_bytes(path.to_bytes()))
        });
        Some(Process { pid, parent: short.pbsi_ppid, name, cwd })
    }

    /// `struct socket_fdinfo` of `<sys/proc_info.h>`, which the libc crate does not have.
    const SOCKET_INFO: libc::c_int = 3;
    const SOCKET_INFO_SIZE: usize = 792;
    const KIND: usize = 256;
    const LOCAL_PORT: usize = 268;
    const VERSION: usize = 288;
    const LOCAL_ADDRESS: usize = 312;
    const TCP_STATE: usize = 344;
    const KIND_TCP: i32 = 2;
    const STATE_LISTEN: i32 = 1;
    const VERSION_6: u8 = 2;

    pub(super) fn listener(info: &[u8; SOCKET_INFO_SIZE]) -> Option<(IpAddr, u16)> {
        let number = |at: usize| i32::from_ne_bytes([info[at], info[at + 1], info[at + 2], info[at + 3]]);
        if number(KIND) != KIND_TCP || number(TCP_STATE) != STATE_LISTEN {
            return None;
        }
        let mut address = [0_u8; 16];
        address.copy_from_slice(&info[LOCAL_ADDRESS..LOCAL_ADDRESS + 16]);
        let address = if info[VERSION] & VERSION_6 != 0 {
            IpAddr::from(Ipv6Addr::from(address))
        } else {
            IpAddr::from(Ipv4Addr::new(address[12], address[13], address[14], address[15]))
        };
        // The port is in network order in the first two bytes.
        Some((address, u16::from_be_bytes([info[LOCAL_PORT], info[LOCAL_PORT + 1]])))
    }

    pub fn sockets(pids: &[u32]) -> Res<Sockets> {
        Ok(pids.iter().map(|pid| (*pid, sockets_of(*pid))).collect())
    }

    fn sockets_of(pid: u32) -> Option<BTreeSet<(IpAddr, u16)>> {
        let mut files: Vec<libc::proc_fdinfo> = Vec::with_capacity(256);
        loop {
            let size = files.capacity() * size_of::<libc::proc_fdinfo>();
            // SAFETY: the system writes at most `size` bytes to the reserved memory.
            let got = unsafe {
                libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDLISTFDS, 0, files.as_mut_ptr().cast(), size as libc::c_int)
            };
            if got <= 0 {
                // A process that has just ended listens on nothing.
                return (!crate::platform::is_process_alive(pid)).then(BTreeSet::new);
            }
            let count = got as usize / size_of::<libc::proc_fdinfo>();
            if count < files.capacity() {
                // SAFETY: the system filled this many entries.
                unsafe { files.set_len(count) };
                break;
            }
            files.reserve(files.capacity() * 2);
        }
        let mut found = BTreeSet::new();
        for file in files.iter().filter(|f| f.proc_fdtype == libc::PROX_FDTYPE_SOCKET as u32) {
            let mut info = [0_u8; SOCKET_INFO_SIZE];
            // SAFETY: the system writes at most the given number of bytes to `info`.
            let got = unsafe {
                libc::proc_pidfdinfo(pid as libc::c_int, file.proc_fd, SOCKET_INFO, info.as_mut_ptr().cast(), SOCKET_INFO_SIZE as libc::c_int)
            };
            // Anything shorter is a socket that was closed in between.
            if got as usize == SOCKET_INFO_SIZE {
                found.extend(listener(&info));
            }
        }
        Some(found)
    }
}

#[cfg(windows)]
mod system {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};
    use windows_sys::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCPROW_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
    };
    use windows_sys::Win32::Networking::WinSock::{AF_INET, AF_INET6};

    pub fn processes() -> Res<Vec<Process>> {
        let all = crate::platform::processes().map_err(|e| format!("Could not list the processes: {e}"))?;
        Ok(all.into_iter().map(|(pid, parent, name)| Process { pid, parent, name, cwd: None }).collect())
    }

    /// The table as the system lays it out: a count, then the rows.
    fn table<T: Copy>(family: u16) -> Res<Vec<T>> {
        let mut size = 0_u32;
        let mut buffer: Vec<u32> = Vec::new();
        for _ in 0..8 {
            let at = if buffer.is_empty() { std::ptr::null_mut() } else { buffer.as_mut_ptr().cast() };
            // SAFETY: `size` is the number of bytes at `at`, and 0 for the first question.
            let code = unsafe { GetExtendedTcpTable(at, &mut size, 0, family.into(), TCP_TABLE_OWNER_PID_LISTENER, 0) };
            if code == NO_ERROR && !buffer.is_empty() {
                let room = (buffer.len() - 1) * 4 / std::mem::size_of::<T>();
                let count = (buffer[0] as usize).min(room);
                // SAFETY: the rows follow the count, are plain numbers aligned to 4 bytes and lie in the buffer.
                return Ok(unsafe { std::slice::from_raw_parts(buffer.as_ptr().add(1).cast::<T>(), count) }.to_vec());
            }
            if code != ERROR_INSUFFICIENT_BUFFER && code != NO_ERROR {
                return Err(format!("Could not list the ports: {}", std::io::Error::from_raw_os_error(code as i32)));
            }
            buffer.resize(size as usize / 4 + 64, 0);
            size = buffer.len() as u32 * 4;
        }
        Err("The list of ports keeps growing".into())
    }

    pub fn sockets(pids: &[u32]) -> Res<Sockets> {
        let mut all: Sockets = pids.iter().map(|pid| (*pid, Some(BTreeSet::new()))).collect();
        let mut add = |pid: u32, address: IpAddr, port: u32| {
            if let Some(Some(found)) = all.get_mut(&pid) {
                // The port is in network order in the first two bytes.
                found.insert((address, u16::from_be(port as u16)));
            }
        };
        for row in table::<MIB_TCPROW_OWNER_PID>(AF_INET)? {
            add(row.dwOwningPid, Ipv4Addr::from(row.dwLocalAddr.to_ne_bytes()).into(), row.dwLocalPort);
        }
        for row in table::<MIB_TCP6ROW_OWNER_PID>(AF_INET6)? {
            add(row.dwOwningPid, Ipv6Addr::from(row.ucLocalAddr).into(), row.dwLocalPort);
        }
        Ok(all)
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod system {
    use super::*;

    pub fn processes() -> Res<Vec<Process>> {
        Err("Listing ports needs macOS or Windows".into())
    }
    pub fn sockets(_: &[u32]) -> Res<Sockets> {
        Err("Listing ports needs macOS or Windows".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn process(pid: u32, parent: u32, cwd: Option<&str>) -> Process {
        Process { pid, parent, name: format!("p{pid}"), cwd: cwd.map(Into::into) }
    }

    fn scope() -> Scope {
        Scope { roots: vec!["/w".into(), "/w/nested".into()], terminals: [(7, (20, "/w".into()))].into(), owners: vec![10] }
    }

    #[test]
    fn a_port_belongs_to_the_innermost_worktree_and_to_its_terminal() {
        let all = [
            process(10, 1, Some("/w")), process(20, 10, Some("/w")), process(21, 20, Some("/elsewhere")),
            process(30, 1, Some("/w/nested/src")), process(31, 1, Some("/wide")), process(40, 10, Some("/data")), process(50, 1, None),
        ];
        let listening = |pids: &[u32]| Ok(pids.iter().map(|pid| {
            (*pid, (*pid != 40).then(|| BTreeSet::from([(IpAddr::from([127, 0, 0, 1]), 3000 + *pid as u16)])))
        }).collect());
        let seen = scope().report(&all, None, listening).unwrap();
        let rows: Vec<_> = seen["ports"].as_array().unwrap().iter()
            .map(|p| (p["pid"].as_u64().unwrap(), p["worktree"].as_str(), p["terminal"].as_u64())).collect();
        // The daemon itself is not listed, although it runs in a worktree.
        assert_eq!(rows, [(20, Some("/w"), Some(7)), (21, Some("/w"), Some(7)), (30, Some("/w/nested"), None)]);
        assert_eq!((&seen["ports"][0]["address"], &seen["ports"][0]["port"]), (&json!("127.0.0.1"), &json!(3020)));
        // What could not be read is said and not left out.
        assert_eq!((&seen["unreadable"][0]["pid"], &seen["hidden"]), (&json!(40), &json!(1)));
        let nested = scope().report(&all, Some(Path::new("/w/nested")), listening).unwrap();
        assert_eq!((nested["ports"].as_array().unwrap().len(), &nested["ports"][0]["pid"]), (1, &json!(30)));
    }

    #[test]
    fn a_circle_of_reused_pids_ends() {
        let all = [process(5, 6, Some("/x")), process(6, 5, Some("/x"))];
        assert_eq!(scope().report(&all, None, |_| Ok(Sockets::new())).unwrap()["ports"], json!([]));
    }

    #[tokio::test]
    async fn only_registered_worktrees_are_answered() {
        let tmp = tempfile::tempdir().unwrap();
        let config = Config::at(&tmp.path().join("data")).unwrap();
        let db = Db::open(&config.database()).unwrap();
        let error = list(&config, &db, tmp.path().to_str()).await.unwrap_err();
        assert!(error.contains("not a registered workspace"), "{error}");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_system_tells_name_parent_and_folder_of_this_process() {
        let all = system::processes().unwrap();
        let own = all.iter().find(|p| p.pid == std::process::id()).unwrap();
        assert_eq!(own.cwd.as_deref(), Some(crate::platform::canonicalize(&std::env::current_dir().unwrap()).unwrap().as_path()));
        assert!(own.parent > 0 && !own.name.is_empty());
        assert!(system::sockets(&[own.pid]).unwrap()[&own.pid].is_some());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_listening_socket_is_read_as_the_system_lays_it_out() {
        let mut info = [0_u8; 792];
        info[256..260].copy_from_slice(&2_i32.to_ne_bytes());
        info[344..348].copy_from_slice(&1_i32.to_ne_bytes());
        info[268..270].copy_from_slice(&8080_u16.to_be_bytes());
        info[288] = 1;
        info[324..328].copy_from_slice(&[127, 0, 0, 1]);
        assert_eq!(system::listener(&info), Some((IpAddr::from([127, 0, 0, 1]), 8080)));
        info[288] = 2;
        info[312..328].copy_from_slice(&std::net::Ipv6Addr::LOCALHOST.octets());
        assert_eq!(system::listener(&info), Some((std::net::Ipv6Addr::LOCALHOST.into(), 8080)));
        info[344] = 4;
        assert_eq!(system::listener(&info), None, "a connection is no listener");
    }
}
