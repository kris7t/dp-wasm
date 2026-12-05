//! Prepares an unprivileged sandbox host process before executing Node.

use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use crate::landlock;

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
    super::exec(program, args)
}

fn usage() -> ExitCode {
    eprintln!("usage: {USAGE}");
    ExitCode::from(2)
}
