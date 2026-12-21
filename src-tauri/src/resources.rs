use crate::harness::HarnessHost;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::process::Command;
#[cfg(target_os = "macos")]
use std::sync::{Mutex, OnceLock};
use tauri::State;

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn mach_host_self() -> u32;
}

#[derive(Clone)]
pub(crate) struct ProcessRoot {
    pub session_id: String,
    pub pid: u32,
    pub identity: Option<String>,
    pub cwd: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceUsage {
    cpu_percent: Option<f64>,
    memory_pressure: Option<u32>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnedProcess {
    pid: u32,
    identity: String,
    session_id: String,
    cwd: String,
    command: String,
    cpu_percent: f64,
    memory_bytes: u64,
    agent: bool,
}

#[derive(Clone)]
struct Process {
    pid: u32,
    parent: u32,
    command: String,
    cpu: f64,
    memory: u64,
}

/// Kernel process birth time prevents PID reuse from authorizing a stop.
#[cfg(target_os = "macos")]
pub(crate) fn identity(pid: u32) -> Option<String> {
    unsafe {
        let mut info: libc::proc_bsdinfo = std::mem::zeroed();
        let size = std::mem::size_of_val(&info) as i32;
        if libc::proc_pidinfo(
            pid as i32,
            libc::PROC_PIDTBSDINFO,
            0,
            &mut info as *mut _ as *mut _,
            size,
        ) != size
        {
            return None;
        }
        Some(format!(
            "{}:{}:{}",
            pid, info.pbi_start_tvsec, info.pbi_start_tvusec
        ))
    }
}
#[cfg(not(target_os = "macos"))]
pub(crate) fn identity(_pid: u32) -> Option<String> {
    None
}

/// What Activity Monitor calls Memory. Resident size drops as the kernel
/// compresses or swaps a process, which is exactly when this list is read, so
/// it would report an idle 8 GB build daemon as a few megabytes.
#[cfg(target_os = "macos")]
fn footprint(pid: u32) -> Option<u64> {
    if pid <= 1 || pid > i32::MAX as u32 {
        return None;
    }
    unsafe {
        let mut usage: libc::rusage_info_v2 = std::mem::zeroed();
        (libc::proc_pid_rusage(
            pid as i32,
            libc::RUSAGE_INFO_V2,
            &mut usage as *mut _ as *mut libc::rusage_info_t,
        ) == 0)
            .then_some(usage.ri_phys_footprint)
    }
}
#[cfg(not(target_os = "macos"))]
fn footprint(_pid: u32) -> Option<u64> {
    None
}

/// The session a process was started for, and the MonoCode that started it.
#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
struct Marker {
    parent: u32,
    /// Absent on what an older MonoCode started.
    session_id: Option<String>,
}

/// `KERN_PROCARGS2` is the argument count, the executable path, padding, the
/// arguments, then the environment the process was started with.
#[cfg(any(target_os = "macos", test))]
fn marker_from_procargs(buffer: &[u8]) -> Option<Marker> {
    use crate::harness::{HARNESS_PARENT_ENV, HARNESS_SESSION_ENV};
    let count = i32::from_ne_bytes(buffer.get(..4)?.try_into().ok()?);
    if count < 0 {
        return None;
    }
    let rest = &buffer[4..];
    let path_end = rest.iter().position(|byte| *byte == 0)?;
    let padding = rest[path_end..]
        .iter()
        .take_while(|byte| **byte == 0)
        .count();
    let mut rest = &rest[path_end + padding..];
    for _ in 0..count {
        let end = rest.iter().position(|byte| *byte == 0)?;
        rest = &rest[end + 1..];
    }
    let mut parent = None;
    let mut session_id = None;
    for entry in rest.split(|byte| *byte == 0) {
        if entry.is_empty() {
            break;
        }
        let Ok(entry) = std::str::from_utf8(entry) else {
            continue;
        };
        let Some((key, value)) = entry.split_once('=') else {
            continue;
        };
        if key == HARNESS_PARENT_ENV && parent.is_none() {
            parent = value.parse::<u32>().ok().filter(|p| *p > 1);
        } else if key == HARNESS_SESSION_ENV && session_id.is_none() && !value.is_empty() {
            session_id = Some(value.to_string());
        }
    }
    Some(Marker {
        parent: parent?,
        session_id,
    })
}

/// macOS returns no environment for Apple's own binaries, so a detached
/// `/bin/zsh` stays unattributed; the JVMs, Node and Dart that hold the memory
/// are readable.
#[cfg(target_os = "macos")]
fn procargs(pid: u32) -> Option<Vec<u8>> {
    if pid <= 1 || pid > i32::MAX as u32 {
        return None;
    }
    unsafe {
        let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid as i32];
        for _ in 0..2 {
            let mut length = 0usize;
            if libc::sysctl(
                mib.as_mut_ptr(),
                3,
                std::ptr::null_mut(),
                &mut length,
                std::ptr::null_mut(),
                0,
            ) != 0
                || length == 0
            {
                return None;
            }
            let mut buffer = vec![0u8; length];
            if libc::sysctl(
                mib.as_mut_ptr(),
                3,
                buffer.as_mut_ptr() as *mut _,
                &mut length,
                std::ptr::null_mut(),
                0,
            ) == 0
            {
                buffer.truncate(length);
                return Some(buffer);
            }
            if std::io::Error::last_os_error().raw_os_error() != Some(libc::ENOMEM) {
                return None;
            }
        }
        None
    }
}

#[cfg(target_os = "macos")]
fn marker(pid: u32) -> Option<Marker> {
    marker_from_procargs(&procargs(pid)?)
}
#[cfg(not(target_os = "macos"))]
fn marker(_pid: u32) -> Option<Marker> {
    None
}

#[cfg(unix)]
fn alive(pid: u32) -> bool {
    pid > 1
        && pid <= i32::MAX as u32
        && unsafe {
            libc::kill(pid as i32, 0) == 0
                || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
        }
}
#[cfg(not(unix))]
fn alive(_pid: u32) -> bool {
    false
}

#[tauri::command]
pub fn resource_usage() -> ResourceUsage {
    #[cfg(target_os = "macos")]
    unsafe {
        static CPU: Mutex<Option<[u32; 4]>> = Mutex::new(None);
        static HOST: OnceLock<u32> = OnceLock::new();
        let host = *HOST.get_or_init(|| mach_host_self());
        let mut ticks = [0u32; 4];
        let mut count = 4;
        let mut cpu_percent = None;
        if libc::host_statistics(
            host,
            libc::HOST_CPU_LOAD_INFO,
            ticks.as_mut_ptr() as *mut i32,
            &mut count,
        ) == 0
        {
            let mut previous = CPU.lock().unwrap_or_else(|error| error.into_inner());
            if let Some(before) = *previous {
                let delta: Vec<u64> = ticks
                    .iter()
                    .zip(before)
                    .map(|(now, old)| now.wrapping_sub(old) as u64)
                    .collect();
                let total: u64 = delta.iter().sum();
                if total > 0 {
                    cpu_percent = Some(100.0 * (total - delta[2]) as f64 / total as f64);
                }
            }
            *previous = Some(ticks);
        }
        let mut pressure: u32 = 0;
        let mut length = std::mem::size_of_val(&pressure);
        let ok = libc::sysctlbyname(
            c"kern.memorystatus_vm_pressure_level".as_ptr(),
            &mut pressure as *mut _ as *mut _,
            &mut length,
            std::ptr::null_mut(),
            0,
        ) == 0;
        ResourceUsage {
            cpu_percent,
            memory_pressure: ok.then_some(pressure),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        ResourceUsage {
            cpu_percent: None,
            memory_pressure: os_memory_pressure(),
        }
    }
}

#[cfg(any(target_os = "windows", target_os = "linux", test))]
fn memory_pressure_from_percent(used_percent: u32) -> u32 {
    if used_percent >= 92 {
        4
    } else if used_percent >= 82 {
        2
    } else {
        1
    }
}

#[cfg(target_os = "windows")]
fn os_memory_pressure() -> Option<u32> {
    #[repr(C)]
    #[allow(non_snake_case)]
    struct MemoryStatusEx {
        dwLength: u32,
        dwMemoryLoad: u32,
        ullTotalPhys: u64,
        ullAvailPhys: u64,
        ullTotalPageFile: u64,
        ullAvailPageFile: u64,
        ullTotalVirtual: u64,
        ullAvailVirtual: u64,
        ullAvailExtendedVirtual: u64,
    }
    unsafe extern "system" {
        fn GlobalMemoryStatusEx(lp_buffer: *mut MemoryStatusEx) -> i32;
    }
    let mut status = MemoryStatusEx {
        dwLength: std::mem::size_of::<MemoryStatusEx>() as u32,
        dwMemoryLoad: 0,
        ullTotalPhys: 0,
        ullAvailPhys: 0,
        ullTotalPageFile: 0,
        ullAvailPageFile: 0,
        ullTotalVirtual: 0,
        ullAvailVirtual: 0,
        ullAvailExtendedVirtual: 0,
    };
    let ok = unsafe { GlobalMemoryStatusEx(&mut status as *mut MemoryStatusEx) };
    if ok == 0 {
        return None;
    }
    Some(memory_pressure_from_percent(status.dwMemoryLoad))
}

#[cfg(any(target_os = "linux", test))]
fn parse_meminfo_used_percent(contents: &str) -> Option<u32> {
    let mut total_kb: Option<u64> = None;
    let mut avail_kb: Option<u64> = None;
    for line in contents.lines() {
        if let Some(rest) = line.strip_prefix("MemTotal:") {
            total_kb = rest.split_whitespace().next()?.parse::<u64>().ok();
        } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
            avail_kb = rest.split_whitespace().next()?.parse::<u64>().ok();
        }
        if total_kb.is_some() && avail_kb.is_some() {
            break;
        }
    }
    let total = total_kb?;
    let avail = avail_kb?;
    if total == 0 {
        return None;
    }
    let used = total.saturating_sub(avail);
    Some(((used * 100) / total) as u32)
}

#[cfg(target_os = "linux")]
fn os_memory_pressure() -> Option<u32> {
    let contents = std::fs::read_to_string("/proc/meminfo").ok()?;
    parse_meminfo_used_percent(&contents).map(memory_pressure_from_percent)
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
fn os_memory_pressure() -> Option<u32> {
    None
}

fn process_snapshot() -> Result<HashMap<u32, Process>, String> {
    let output = Command::new("/bin/ps")
        .env("LC_ALL", "C")
        .args(["-axww", "-o", "pid=,ppid=,%cpu=,rss=,command="])
        .output()
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err("Could not read process usage".into());
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(parse_process)
        .map(|process| (process.pid, process))
        .collect())
}

fn parse_process(line: &str) -> Option<Process> {
    let mut fields = line.split_whitespace();
    Some(Process {
        pid: fields.next()?.parse().ok()?,
        parent: fields.next()?.parse().ok()?,
        cpu: fields.next()?.parse().ok()?,
        memory: fields.next()?.parse::<u64>().ok()?.saturating_mul(1024),
        command: fields.collect::<Vec<_>>().join(" "),
    })
}

/// A build daemon that left its session's process tree. Gradle and Kotlin
/// daemons reparent to launchd once the client that started them exits, so
/// ancestry alone forgets them while they go on holding their heap.
#[derive(Clone, Debug, PartialEq)]
struct Detached {
    session_id: String,
    identity: String,
}

/// The process a row is owned through: a live agent, or a detached daemon.
#[derive(Clone, Debug, PartialEq)]
struct Owner<'a> {
    session_id: &'a str,
    cwd: &'a str,
    anchor: u32,
    anchor_identity: &'a str,
    agent: bool,
}

fn detached(
    processes: &HashMap<u32, Process>,
    roots: &[ProcessRoot],
    app: u32,
    identity: impl Fn(u32) -> Option<String>,
    marker: impl Fn(u32) -> Option<Marker>,
    alive: impl Fn(u32) -> bool,
) -> HashMap<u32, Detached> {
    processes
        .values()
        .filter(|process| process.parent == 1 && roots.iter().all(|root| root.pid != process.pid))
        .filter_map(|process| {
            let marker = marker(process.pid)?;
            // Another running MonoCode accounts for its own sessions.
            if marker.parent != app && alive(marker.parent) {
                return None;
            }
            Some((
                process.pid,
                Detached {
                    session_id: marker.session_id.unwrap_or_default(),
                    identity: identity(process.pid)?,
                },
            ))
        })
        .collect()
}

fn owner<'a>(
    pid: u32,
    processes: &HashMap<u32, Process>,
    roots: &'a [ProcessRoot],
    detached: &'a HashMap<u32, Detached>,
) -> Option<Owner<'a>> {
    let mut seen = HashSet::new();
    let mut current = pid;
    while current > 1 && seen.insert(current) {
        if let Some(root) = roots
            .iter()
            .find(|root| root.pid == current && root.identity.is_some())
        {
            return Some(Owner {
                session_id: &root.session_id,
                cwd: &root.cwd,
                anchor: root.pid,
                anchor_identity: root.identity.as_deref().unwrap_or_default(),
                agent: true,
            });
        }
        if let Some(daemon) = detached.get(&current) {
            return Some(Owner {
                session_id: &daemon.session_id,
                cwd: "",
                anchor: current,
                anchor_identity: &daemon.identity,
                agent: false,
            });
        }
        current = processes.get(&current)?.parent;
    }
    None
}

fn verified_roots(host: &HarnessHost) -> Vec<ProcessRoot> {
    host.process_roots()
        .into_iter()
        .filter(|root| root.identity.is_some() && identity(root.pid) == root.identity)
        .collect()
}

#[tauri::command]
pub async fn resource_processes(host: State<'_, HarnessHost>) -> Result<Vec<OwnedProcess>, String> {
    let roots = verified_roots(&host);
    crate::background_work::read(move || {
        let processes = process_snapshot()?;
        let detached = detached(
            &processes,
            &roots,
            std::process::id(),
            identity,
            marker,
            alive,
        );
        let mut owned: Vec<OwnedProcess> = processes
            .values()
            .filter_map(|process| {
                let owner = owner(process.pid, &processes, &roots, &detached)?;
                Some(OwnedProcess {
                    pid: process.pid,
                    identity: identity(process.pid)?,
                    session_id: owner.session_id.to_string(),
                    cwd: owner.cwd.to_string(),
                    command: process.command.clone(),
                    cpu_percent: process.cpu,
                    memory_bytes: footprint(process.pid).unwrap_or(process.memory),
                    agent: owner.agent && process.pid == owner.anchor,
                })
            })
            .collect();
        owned.sort_by(|a, b| {
            b.cpu_percent
                .total_cmp(&a.cpu_percent)
                .then(b.memory_bytes.cmp(&a.memory_bytes))
        });
        Ok(owned)
    })
    .await?
}

fn validate_tool<'a>(
    pid: u32,
    stamp: &str,
    processes: &HashMap<u32, Process>,
    roots: &'a [ProcessRoot],
    detached: &'a HashMap<u32, Detached>,
) -> Result<Owner<'a>, String> {
    let owner = owner(pid, processes, roots, detached)
        .ok_or("This process is no longer owned by MonoCode")?;
    if identity(owner.anchor).as_deref() != Some(owner.anchor_identity) {
        return Err("The owning agent has exited or changed".into());
    }
    if owner.agent && owner.anchor == pid {
        return Err("Use Stop agent for the agent process".into());
    }
    if identity(pid).as_deref() != Some(stamp) {
        return Err("This process has exited or changed; refresh the list".into());
    }
    if !live_descendant(pid, owner.anchor, owner.anchor_identity) {
        return Err("This process is no longer owned by MonoCode".into());
    }
    Ok(owner)
}

// A ps snapshot is for display, not authority to signal a PID. Walk current
// kernel parent links as well, so a reused descendant PID cannot be targeted.
#[cfg(target_os = "macos")]
fn live_descendant(pid: u32, ancestor: u32, stamp: &str) -> bool {
    let mut current = pid;
    let mut seen = HashSet::new();
    while current > 1 && seen.insert(current) {
        if current == ancestor {
            return identity(ancestor).as_deref() == Some(stamp);
        }
        unsafe {
            let mut info: libc::proc_bsdinfo = std::mem::zeroed();
            let size = std::mem::size_of_val(&info) as i32;
            if libc::proc_pidinfo(
                current as i32,
                libc::PROC_PIDTBSDINFO,
                0,
                &mut info as *mut _ as *mut _,
                size,
            ) != size
            {
                return false;
            }
            current = info.pbi_ppid;
        }
    }
    false
}
#[cfg(not(target_os = "macos"))]
fn live_descendant(_pid: u32, _ancestor: u32, _stamp: &str) -> bool {
    false
}

/// Called only by the user's Stop build/tool action. Never by pressure detection.
#[tauri::command]
pub async fn resource_stop_tool(
    host: State<'_, HarnessHost>,
    pid: u32,
    identity: String,
) -> Result<(), String> {
    let roots = verified_roots(&host);
    // A user's stop request must not queue behind optional Git/index reads.
    tauri::async_runtime::spawn_blocking(move || stop_tool(pid, &identity, &roots))
        .await
        .map_err(|error| error.to_string())?
}

fn stop_tool(pid: u32, stamp: &str, roots: &[ProcessRoot]) -> Result<(), String> {
    let processes = process_snapshot()?;
    let detached = detached(
        &processes,
        roots,
        std::process::id(),
        identity,
        marker,
        alive,
    );
    let anchor = validate_tool(pid, stamp, &processes, roots, &detached)?.anchor;
    let mut subtree = HashSet::from([pid]);
    loop {
        let before = subtree.len();
        for process in processes.values() {
            if subtree.contains(&process.parent)
                && process.pid != anchor
                && owner(process.pid, &processes, roots, &detached)
                    .is_some_and(|entry| entry.anchor == anchor)
            {
                subtree.insert(process.pid);
            }
        }
        if before == subtree.len() {
            break;
        }
    }
    let targets: Vec<_> = subtree
        .into_iter()
        .filter_map(|candidate| {
            let birth = identity(candidate)?;
            if !live_descendant(candidate, pid, stamp)
                || identity(candidate).as_ref() != Some(&birth)
            {
                return None;
            }
            Some((candidate, birth))
        })
        .collect();
    #[cfg(unix)]
    for (pid, stamp) in &targets {
        if identity(*pid).as_ref() == Some(stamp) {
            unsafe {
                libc::kill(*pid as i32, libc::SIGTERM);
            }
        }
    }
    // Escalation belongs to this explicit stop request; recheck birth times.
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(2));
        #[cfg(not(unix))]
        let _ = targets;
        #[cfg(unix)]
        for (pid, stamp) in targets {
            if identity(pid).as_ref() == Some(&stamp) {
                unsafe {
                    libc::kill(pid as i32, libc::SIGKILL);
                }
            }
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(target_os = "macos")]
    use crate::harness::{HARNESS_PARENT_ENV, HARNESS_SESSION_ENV};

    fn procargs_of(args: &[&str], env: &[&str]) -> Vec<u8> {
        let mut buffer = (args.len() as i32).to_ne_bytes().to_vec();
        buffer.extend_from_slice(b"/usr/bin/java\0\0\0\0");
        for part in args.iter().chain(env) {
            buffer.extend_from_slice(part.as_bytes());
            buffer.push(0);
        }
        buffer.push(0);
        buffer
    }

    fn table(rows: &[&str]) -> HashMap<u32, Process> {
        rows.iter()
            .filter_map(|row| parse_process(row))
            .map(|row| (row.pid, row))
            .collect()
    }

    #[test]
    fn memory_pressure_thresholds_align_with_frontend_sample_pressure() {
        assert_eq!(memory_pressure_from_percent(40), 1);
        assert_eq!(memory_pressure_from_percent(82), 2);
        assert_eq!(memory_pressure_from_percent(91), 2);
        assert_eq!(memory_pressure_from_percent(92), 4);
    }

    #[test]
    fn meminfo_parser_calculates_used_percentage() {
        let sample = "MemTotal:       16000000 kB\nMemFree:         1000000 kB\nMemAvailable:    2400000 kB\n";
        assert_eq!(parse_meminfo_used_percent(sample), Some(85));
        assert_eq!(
            parse_meminfo_used_percent(sample).map(memory_pressure_from_percent),
            Some(2)
        );
    }

    #[test]
    fn ancestry_never_includes_unrelated_or_ancestor_processes() {
        let processes = table(&[
            "10 1 0.0 100 agent",
            "11 10 120.0 2048 cargo build",
            "12 11 100.0 4096 rustc module.rs",
            "20 1 10.0 100 unrelated",
        ]);
        let roots = [ProcessRoot {
            session_id: "owned".into(),
            pid: 10,
            identity: Some("10:1:1".into()),
            cwd: "/worktree".into(),
        }];
        let none = HashMap::new();
        assert_eq!(
            owner(12, &processes, &roots, &none).unwrap().session_id,
            "owned"
        );
        assert!(owner(20, &processes, &roots, &none).is_none());
        assert!(owner(1, &processes, &roots, &none).is_none());
        assert!(validate_tool(10, "10:1:1", &processes, &roots, &none).is_err());
        assert!(validate_tool(12, "stale", &processes, &roots, &none).is_err());
    }

    #[test]
    fn marker_is_read_from_the_environment_not_the_arguments() {
        let buffer = procargs_of(
            &["java", "", "MONOCODE_HARNESS_SESSION=forged"],
            &[
                "HOME=/Users/a",
                "MONOCODE_HARNESS_PARENT=42",
                "MONOCODE_HARNESS_SESSION=s1",
            ],
        );
        assert_eq!(
            marker_from_procargs(&buffer),
            Some(Marker {
                parent: 42,
                session_id: Some("s1".into())
            })
        );
        assert_eq!(
            marker_from_procargs(&procargs_of(&["java"], &["MONOCODE_HARNESS_PARENT=42"])),
            Some(Marker {
                parent: 42,
                session_id: None
            })
        );
        assert_eq!(
            marker_from_procargs(&procargs_of(&["java"], &["HOME=/Users/a"])),
            None
        );
        assert_eq!(marker_from_procargs(&[1, 0]), None);
    }

    #[test]
    fn a_daemon_that_reparented_to_launchd_stays_with_its_session() {
        let processes = table(&[
            "10 1 0.0 100 claude",
            "11 10 5.0 100 zsh",
            "30 1 0.0 100 java GradleDaemon",
            "31 30 0.0 100 java KotlinCompileDaemon",
            "40 1 0.0 100 java GradleDaemon",
            "50 1 0.0 100 java GradleDaemon",
            "60 1 0.0 100 unrelated",
        ]);
        let roots = [ProcessRoot {
            session_id: "live".into(),
            pid: 10,
            identity: Some("10:1:1".into()),
            cwd: "/worktree".into(),
        }];
        let marker = |pid: u32| match pid {
            30 => Some(Marker {
                parent: 7,
                session_id: Some("live".into()),
            }),
            // Left behind by an older MonoCode that has since quit.
            40 => Some(Marker {
                parent: 8,
                session_id: None,
            }),
            // Owned by a second MonoCode that is still running.
            50 => Some(Marker {
                parent: 9,
                session_id: Some("other".into()),
            }),
            _ => None,
        };
        let found = detached(
            &processes,
            &roots,
            7,
            |pid| Some(format!("{pid}:1:1")),
            marker,
            |pid| pid == 9,
        );
        assert_eq!(found.len(), 2);
        let daemon = owner(31, &processes, &roots, &found).unwrap();
        assert_eq!(
            (daemon.session_id, daemon.anchor, daemon.agent),
            ("live", 30, false)
        );
        assert_eq!(
            owner(40, &processes, &roots, &found).unwrap().session_id,
            ""
        );
        assert!(owner(50, &processes, &roots, &found).is_none());
        assert!(owner(60, &processes, &roots, &found).is_none());
        let tool = owner(11, &processes, &roots, &found).unwrap();
        assert_eq!(
            (tool.session_id, tool.anchor, tool.agent),
            ("live", 10, true)
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn stopping_a_tool_preserves_its_agent_and_sibling() {
        struct Child(std::process::Child);
        impl Drop for Child {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        let root_pid = std::process::id();
        let root = ProcessRoot {
            session_id: "test".into(),
            pid: root_pid,
            identity: identity(root_pid),
            cwd: "/tmp".into(),
        };
        let mut tool = Child(Command::new("/bin/sleep").arg("30").spawn().unwrap());
        let mut sibling = Child(Command::new("/bin/sleep").arg("30").spawn().unwrap());
        let pid = tool.0.id();
        let stamp = identity(pid).unwrap();
        assert!(stop_tool(pid, "stale identity", std::slice::from_ref(&root)).is_err());
        assert!(tool.0.try_wait().unwrap().is_none());
        stop_tool(pid, &stamp, std::slice::from_ref(&root)).unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while tool.0.try_wait().unwrap().is_none() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(tool.0.try_wait().unwrap().is_some());
        assert!(sibling.0.try_wait().unwrap().is_none());
        assert_eq!(identity(root_pid), root.identity);
    }

    #[cfg(target_os = "macos")]
    /// Stands in for a build daemon. macOS hides the environment of Apple's
    /// own binaries, so `/bin/sleep` cannot carry a readable marker.
    #[test]
    #[ignore = "helper process for a_detached_daemon_is_found_measured_and_stopped"]
    fn sleeps_as_a_detached_daemon() {
        std::thread::sleep(std::time::Duration::from_secs(30));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_detached_daemon_is_found_measured_and_stopped() {
        struct Kill(u32);
        impl Drop for Kill {
            fn drop(&mut self) {
                unsafe {
                    libc::kill(self.0 as i32, libc::SIGKILL);
                }
            }
        }
        let helper = format!(
            "{}::sleeps_as_a_detached_daemon",
            module_path!().split_once("::").unwrap().1
        );
        // The shell exits at once, so launchd adopts the helper.
        let output = Command::new("/bin/sh")
            .arg("-c")
            .arg(r#""$0" --ignored --exact "$1" >/dev/null 2>&1 & echo $!"#)
            .arg(std::env::current_exe().unwrap())
            .arg(helper)
            .env(HARNESS_PARENT_ENV, std::process::id().to_string())
            .env(HARNESS_SESSION_ENV, "session-a")
            .output()
            .unwrap();
        let pid: u32 = String::from_utf8_lossy(&output.stdout)
            .trim()
            .parse()
            .unwrap();
        let _guard = Kill(pid);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        let found = loop {
            let processes = process_snapshot().unwrap();
            let found = detached(&processes, &[], std::process::id(), identity, marker, alive);
            if let Some(daemon) = found.get(&pid) {
                break daemon.clone();
            }
            assert!(
                std::time::Instant::now() < deadline,
                "helper never detached"
            );
            std::thread::sleep(std::time::Duration::from_millis(20));
        };
        assert_eq!(found.session_id, "session-a");
        assert!(footprint(pid).unwrap() > 0);
        assert!(stop_tool(pid, "stale identity", &[]).is_err());
        assert_eq!(identity(pid), Some(found.identity.clone()));
        stop_tool(pid, &found.identity, &[]).unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while identity(pid).is_some() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert_eq!(identity(pid), None);
    }
}
