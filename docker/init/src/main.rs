//! `dp-wasm-init`: entrypoint of the dp-wasm container image.
//!
//! Docker mounts a container's (private) cgroup namespace read-only, unless
//! the container is started with `--security-opt writable-cgroups=true`
//! (Docker 28 and later). Otherwise, with `CAP_SYS_ADMIN`, this remounts it
//! read-write so that the grader can confine its sandbox processes in child
//! cgroups. Before executing the program, it
//! drops every capability the grader doesn't need (it keeps `CAP_SETUID`,
//! `CAP_SETGID` and `CAP_KILL`, if present) from all capability sets, so
//! nothing that handles assignments or submissions holds `CAP_SYS_ADMIN`, nor
//! the rest of a container runtime's default set.
//!
//! The default AppArmor profiles of container runtimes deny mounts, so the
//! container has to start unconfined (`--security-opt apparmor=unconfined`)
//! for the remount. The runtime's default profile is then put back for the
//! program (see [`apparmor::restore_default_profile`]); if that isn't
//! possible, this refuses to run rather than leave the container unconfined.
//!
//! None of this happens if the runtime already mounted the cgroup namespace
//! read-write (e.g. Docker with `writable-cgroups=true`, or a Kubernetes pod
//! configured for it), if `DP_WASM_CONFINE`
//! is `none`, or if the container lacks `CAP_SYS_ADMIN` (then it runs without
//! privileges, and the grader decides whether it can do without cgroups). The
//! runtime's AppArmor setting is then left alone; capabilities are reduced
//! all the same.

mod apparmor;
mod capabilities;
mod cgroup;
mod landlock;
mod sandbox_exec;
mod seccomp;

use std::env;
use std::ffi::OsString;
use std::os::unix::process::CommandExt as _;
use std::process::{Command, ExitCode};

/// The grader's setting for cgroup confinement (see `--confine`).
const CONFINE_VARIABLE: &str = "DP_WASM_CONFINE";

/// Whether the grader wants cgroups, from the same variable it reads. (A
/// `--confine` flag overrides it there; this only decides whether to prepare.)
#[derive(Clone, Copy, PartialEq, Eq)]
enum Confine {
    /// `none`: don't touch the cgroup mount.
    None,
    /// `auto` or unset: prepare cgroups if this container has the privileges.
    Auto,
    /// `cgroup` (or anything else; the grader rejects invalid values).
    Required,
}

impl Confine {
    fn from_environment() -> Self {
        match env::var(CONFINE_VARIABLE).as_deref() {
            Ok("none") => Self::None,
            Ok("auto" | "") | Err(_) => Self::Auto,
            Ok(_) => Self::Required,
        }
    }
}

fn main() -> ExitCode {
    let mut args = env::args_os().skip(1);
    match args.next().as_deref().and_then(|mode| mode.to_str()) {
        Some("container-init") => {
            if let Some(program) = args.next() {
                return container_init(program, args);
            }
        }
        Some("sandbox-exec") => return sandbox_exec::run(args),
        Some("landlock-probe") if args.next().is_none() => {
            return match landlock_abi() {
                Ok(abi) => {
                    println!("{abi}");
                    ExitCode::SUCCESS
                }
                Err(exit) => exit,
            };
        }
        _ => {}
    }
    eprintln!("usage: dp-wasm-init container-init program [arguments...]");
    eprintln!("       {}", sandbox_exec::USAGE);
    eprintln!("       dp-wasm-init landlock-probe");
    ExitCode::from(2)
}

fn landlock_abi() -> Result<libc::c_long, ExitCode> {
    match landlock::availability() {
        Ok(landlock::Availability::Available(abi)) => Ok(abi),
        Ok(landlock::Availability::Unavailable(reason)) => {
            eprintln!("dp-wasm-init: {reason}");
            Err(ExitCode::from(78))
        }
        Err(error) => {
            eprintln!("dp-wasm-init: querying the Landlock ABI: {error}");
            Err(ExitCode::FAILURE)
        }
    }
}

fn container_init(program: OsString, args: impl Iterator<Item = OsString>) -> ExitCode {
    let confine = Confine::from_environment();
    if confine != Confine::None && !cgroup::writable() {
        if capabilities::holds_sys_admin() {
            if let Err(error) = cgroup::remount_writable() {
                eprintln!(
                    "dp-wasm-init: {} stays read-only ({error}); the remount needs \
                     --security-opt apparmor=unconfined where AppArmor is enabled",
                    cgroup::MOUNT_POINT
                );
            }
            // The container was presumably started unconfined only for the remount.
            if apparmor::unconfined()
                && let Err(message) = apparmor::restore_default_profile()
            {
                eprintln!("dp-wasm-init: refusing to run unconfined: {message}");
                return ExitCode::FAILURE;
            }
        } else if confine == Confine::Required {
            // The grader will refuse to run; say how to fix it.
            eprintln!(
                "dp-wasm-init: {} is read-only; cgroup confinement needs \
                 --security-opt writable-cgroups=true (Docker 28 and later), or else \
                 --cap-add SYS_ADMIN and, where AppArmor is enabled, \
                 --security-opt apparmor=unconfined \
                 (or -e {CONFINE_VARIABLE}=auto to grade without cgroups)",
                cgroup::MOUNT_POINT
            );
        }
    }

    if let Err(error) = capabilities::reduce_to_grader_needs() {
        eprintln!(
            "dp-wasm-init: dropping capabilities: {error} (dropping them from the bounding set \
             needs CAP_SETPCAP)"
        );
        return ExitCode::FAILURE;
    }
    exec(program, args)
}

fn exec(program: OsString, args: impl Iterator<Item = OsString>) -> ExitCode {
    let error = Command::new(&program).args(args).exec();
    eprintln!(
        "dp-wasm-init: executing {}: {error}",
        program.to_string_lossy()
    );
    ExitCode::from(127)
}
