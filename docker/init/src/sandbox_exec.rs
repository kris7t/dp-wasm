//! Prepares an unprivileged sandbox host process before executing Node.

use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use rustix::thread::set_no_new_privs;

use crate::{landlock, seccomp};

// Node's launch contract reserves standard I/O and channel fd 3.
const FIRST_UNUSED_FD: u32 = 4;

pub const USAGE: &str =
    "dp-wasm-init sandbox-exec [--no-landlock] [--read path]... -- program [arguments...]";

pub fn run(args: impl Iterator<Item = OsString>) -> ExitCode {
    let mut args = args.peekable();
    let disabled = args.next_if(|arg| arg == "--no-landlock").is_some();
    let mut paths = Vec::new();
    while args.next_if(|arg| arg == "--read").is_some() {
        let Some(path) = args.next() else {
            return usage();
        };
        paths.push(PathBuf::from(path));
    }
    if args.next_if(|arg| arg == "--").is_none() {
        return usage();
    }
    let Some(program) = args.next() else {
        return usage();
    };
    if !Path::new(&program).is_absolute() || paths.iter().any(|path| !path.is_absolute()) {
        eprintln!("dp-wasm-init: sandbox-exec requires absolute paths");
        return ExitCode::from(2);
    }

    // Prefer killing this process over the coordinator at the container limit.
    let _ = fs::write("/proc/self/oom_score_adj", "1000");
    if let Err(error) = close_extra_fds() {
        eprintln!("dp-wasm-init: closing inherited descriptors: {error}");
        return ExitCode::FAILURE;
    }
    if let Err(error) = set_no_new_privs(true) {
        eprintln!("dp-wasm-init: setting no_new_privs: {error}");
        return ExitCode::FAILURE;
    }
    if !disabled {
        let abi = match super::landlock_abi() {
            Ok(abi) => abi,
            Err(exit) => return exit,
        };
        if let Err(error) = landlock::restrict(abi, Path::new(&program), &paths) {
            eprintln!("dp-wasm-init: applying the Landlock policy: {error}");
            return ExitCode::FAILURE;
        }
    }
    if let Err(error) = seccomp::restrict_worker() {
        eprintln!("dp-wasm-init: applying the worker seccomp filter: {error}");
        return ExitCode::FAILURE;
    }
    super::exec(program, args)
}

fn close_extra_fds() -> io::Result<()> {
    // SAFETY: close_range takes only descriptor bounds and flags. This helper
    // is single-threaded and has no owned descriptors open in this range.
    let result = unsafe { libc::syscall(libc::SYS_close_range, FIRST_UNUSED_FD, u32::MAX, 0_u32) };
    if result == 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    if !matches!(
        error.raw_os_error(),
        Some(libc::ENOSYS | libc::EPERM | libc::EACCES)
    ) {
        return Err(error);
    }

    // Older kernels and some container profiles lack close_range. Collect the
    // numbers first so the directory iterator closes its own descriptor.
    let mut descriptors = Vec::new();
    for entry in fs::read_dir("/proc/self/fd")? {
        if let Some(fd) = entry?
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<i32>().ok())
            && fd >= FIRST_UNUSED_FD as i32
        {
            descriptors.push(fd);
        }
    }
    for fd in descriptors {
        // SAFETY: only descriptors outside stdio and the coordinator channel
        // are closed, and no threads or fd owners can be using them here.
        if unsafe { libc::close(fd) } != 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(libc::EBADF) {
                return Err(error);
            }
        }
    }
    Ok(())
}

fn usage() -> ExitCode {
    eprintln!("usage: {USAGE}");
    ExitCode::from(2)
}
