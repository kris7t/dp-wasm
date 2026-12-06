//! Filesystem confinement for the process that will execute Node and its workers.

use std::io;
use std::os::fd::{AsRawFd as _, FromRawFd as _, OwnedFd};
use std::path::{Path, PathBuf};

use rustix::fs::{FileType, Mode, OFlags, fstat, open};

const EXECUTE: u64 = 1 << 0;
const READ_FILE: u64 = 1 << 2;
const READ_DIR: u64 = 1 << 3;
const REFER: u64 = 1 << 13;
const TRUNCATE: u64 = 1 << 14;
const IOCTL_DEV: u64 = 1 << 15;
const RESOLVE_UNIX: u64 = 1 << 16;
const CREATE_RULESET_VERSION: u32 = 1;
const RULE_PATH_BENEATH: u32 = 1;
const SCOPE_ABSTRACT_UNIX_SOCKET: u64 = 1 << 0;
const SCOPE_SIGNAL: u64 = 1 << 1;

// Node's loader and libuv use these Linux paths. Give system libraries read
// access and keep execute permission limited to the program and ELF loaders.
const SYSTEM_READ: &[&str] = &[
    "/lib",
    "/lib64",
    "/usr/lib",
    "/usr/lib64",
    "/etc/ld.so.cache",
    "/etc/localtime",
    "/etc/ssl/openssl.cnf",
    "/usr/share/zoneinfo",
    "/dev/null",
    "/dev/urandom",
    "/proc/self/cgroup",
    "/proc/self/stat",
    "/proc/meminfo",
    "/proc/stat",
    "/sys/fs/cgroup",
];
const ELF_LOADERS: &[&str] = &[
    "/lib64/ld-linux-x86-64.so.2",
    "/lib/ld-linux-aarch64.so.1",
    "/lib/ld-linux-armhf.so.3",
    "/lib/ld-linux.so.2",
    "/lib64/ld64.so.2",
    "/lib/ld-linux-riscv64-lp64d.so.1",
];

#[repr(C, packed)]
struct PathBeneath {
    allowed_access: u64,
    parent_fd: libc::c_int,
}

#[repr(C)]
struct RulesetAttr {
    handled_access_fs: u64,
    handled_access_net: u64,
    scoped: u64,
}

pub enum Availability {
    Available(libc::c_long),
    Unavailable(&'static str),
}

pub fn availability() -> io::Result<Availability> {
    // SAFETY: the ABI query takes a null attributes pointer and a size of zero.
    let abi = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            std::ptr::null::<u64>(),
            0_usize,
            CREATE_RULESET_VERSION,
        )
    };
    if abi >= 0 {
        return Ok(Availability::Available(abi));
    }
    let error = io::Error::last_os_error();
    let reason = match error.raw_os_error() {
        Some(libc::ENOSYS) => "Landlock syscalls are unavailable",
        Some(libc::EOPNOTSUPP) => "Landlock is disabled by the kernel",
        Some(libc::EPERM | libc::EACCES) => "the Landlock ABI probe was denied by the runtime",
        _ => return Err(error),
    };
    Ok(Availability::Unavailable(reason))
}

pub fn restrict(abi: libc::c_long, program: &Path, paths: &[PathBuf]) -> io::Result<()> {
    // Handle every filesystem access bit from ABI 1, plus the ones supported
    // by newer kernels. Only read and execute permissions are granted below.
    let mut handled = REFER - 1;
    for (minimum, access) in [(2, REFER), (3, TRUNCATE), (5, IOCTL_DEV), (9, RESOLVE_UNIX)] {
        if abi >= minimum {
            handled |= access;
        }
    }
    let scoped = abi >= 6;
    let attributes = RulesetAttr {
        handled_access_fs: handled,
        handled_access_net: 0,
        scoped: if scoped {
            SCOPE_ABSTRACT_UNIX_SOCKET | SCOPE_SIGNAL
        } else {
            0
        },
    };
    // Older kernels only need the first field. The scope field arrived in ABI 6.
    let size = if scoped {
        size_of::<RulesetAttr>()
    } else {
        size_of::<u64>()
    };
    // SAFETY: attributes has the Linux landlock_ruleset_attr layout, and size
    // covers the corresponding prefix supported by this kernel.
    let fd = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            &raw const attributes,
            size,
            0_u32,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: a successful syscall returned a fresh, owned, close-on-exec fd.
    let rules = unsafe { OwnedFd::from_raw_fd(libc::c_int::try_from(fd).unwrap()) };
    allow(&rules, program, READ_FILE | EXECUTE, false)?;
    for path in paths {
        allow(&rules, path, READ_FILE | READ_DIR, false)?;
    }
    for path in SYSTEM_READ {
        allow(&rules, Path::new(path), READ_FILE | READ_DIR, true)?;
    }
    for path in ELF_LOADERS {
        allow(&rules, Path::new(path), READ_FILE | EXECUTE, true)?;
    }
    let musl_loader = format!("/lib/ld-musl-{}.so.1", std::env::consts::ARCH);
    allow(&rules, Path::new(&musl_loader), READ_FILE | EXECUTE, true)?;

    // SAFETY: the fd refers to the populated ruleset and no flags are requested.
    let result =
        unsafe { libc::syscall(libc::SYS_landlock_restrict_self, rules.as_raw_fd(), 0_u32) };
    if result < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn allow(rules: &OwnedFd, path: &Path, access: u64, optional: bool) -> io::Result<()> {
    let add_rule = || -> io::Result<()> {
        let file = match open(path, OFlags::PATH | OFlags::CLOEXEC, Mode::empty()) {
            Ok(file) => file,
            Err(error) if optional && error == rustix::io::Errno::NOENT => return Ok(()),
            Err(error) => return Err(error.into()),
        };
        let allowed_access = if FileType::from_raw_mode(fstat(&file)?.st_mode).is_dir() {
            access
        } else {
            access & !READ_DIR
        };
        let rule = PathBeneath {
            allowed_access,
            parent_fd: file.as_raw_fd(),
        };
        // SAFETY: the packed rule matches Linux's landlock_path_beneath_attr,
        // and both descriptors remain open for the duration of this call.
        let result = unsafe {
            libc::syscall(
                libc::SYS_landlock_add_rule,
                rules.as_raw_fd(),
                RULE_PATH_BENEATH,
                &raw const rule,
                0_u32,
            )
        };
        if result < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    };
    add_rule().map_err(|error| io::Error::other(format!("{}: {error}", path.display())))
}
