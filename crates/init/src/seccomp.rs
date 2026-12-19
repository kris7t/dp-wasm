//! Worker-only filter for socket creation, cross-process inspection and
//! signals, new processes and namespaces, IPC objects, and kernel interfaces a
//! worker never needs.
//!
//! Container runtimes' default profiles block several of these too, but the
//! filter must hold on its own: natively, or under a runtime without one.

use std::io;
use std::mem::offset_of;

use linux_raw_sys::{general as sys, ptrace as abi};

const ARCH: u32 = offset_of!(abi::seccomp_data, arch) as u32;
const SYSCALL: u32 = offset_of!(abi::seccomp_data, nr) as u32;
// Socket domains and socketcall operation numbers are C ints. Load the low
// word of the first 64-bit argument on either byte order.
const ARG0: u32 =
    offset_of!(abi::seccomp_data, args) as u32 + if cfg!(target_endian = "big") { 4 } else { 0 };
const DENY: u32 = libc::SECCOMP_RET_ERRNO | libc::EPERM as u32;
const ALLOW: u32 = libc::SECCOMP_RET_ALLOW;
const UNSUPPORTED_FAMILY: u32 = libc::SECCOMP_RET_ERRNO | libc::EAFNOSUPPORT as u32;
const NO_SUCH_SYSCALL: u32 = libc::SECCOMP_RET_ERRNO | libc::ENOSYS as u32;
const DENIED_SYSCALLS: &[u32] = &[
    // Cross-process inspection and interference.
    sys::__NR_ptrace,
    sys::__NR_process_vm_readv,
    sys::__NR_process_vm_writev,
    sys::__NR_process_madvise,
    sys::__NR_pidfd_getfd,
    // Signals to a thread by id alone, or through a descriptor, which could
    // name another process. libc signals its own threads with tgkill.
    sys::__NR_tkill,
    sys::__NR_pidfd_send_signal,
    // Namespaces, user namespaces above all, expose much of the kernel that
    // is otherwise privileged. Creating one with clone is denied below.
    sys::__NR_unshare,
    sys::__NR_setns,
    // Kernel interfaces with a history of exploitable bugs.
    sys::__NR_keyctl,
    sys::__NR_add_key,
    sys::__NR_request_key,
    sys::__NR_bpf,
    sys::__NR_perf_event_open,
    sys::__NR_userfaultfd,
];
/// System V IPC objects and POSIX message queues belong to the IPC namespace,
/// which workers share, and outlive the process that created them. A worker
/// could leave state in one for a later worker to find, so neither may use
/// them. Landlock keeps POSIX shared memory and semaphores, which are files in
/// /dev/shm, out of reach. Which calls exist varies by architecture: some have
/// only the ipc multiplexer for some operations, and 32-bit ones add time64
/// variants (riscv32 has only those).
const IPC_SYSCALLS: &[u32] = &[
    sys::__NR_shmget,
    sys::__NR_shmat,
    sys::__NR_shmdt,
    sys::__NR_shmctl,
    sys::__NR_semget,
    sys::__NR_semctl,
    #[cfg(not(any(
        target_arch = "x86",
        target_arch = "s390x",
        target_arch = "powerpc",
        target_arch = "powerpc64"
    )))]
    sys::__NR_semop,
    #[cfg(not(any(target_arch = "x86", target_arch = "powerpc", target_arch = "riscv32")))]
    sys::__NR_semtimedop,
    sys::__NR_msgget,
    sys::__NR_msgsnd,
    sys::__NR_msgrcv,
    sys::__NR_msgctl,
    sys::__NR_mq_open,
    sys::__NR_mq_unlink,
    sys::__NR_mq_notify,
    sys::__NR_mq_getsetattr,
    #[cfg(not(target_arch = "riscv32"))]
    sys::__NR_mq_timedsend,
    #[cfg(not(target_arch = "riscv32"))]
    sys::__NR_mq_timedreceive,
    #[cfg(any(
        target_arch = "x86",
        target_arch = "arm",
        target_arch = "powerpc",
        target_arch = "riscv32"
    ))]
    sys::__NR_semtimedop_time64,
    #[cfg(any(
        target_arch = "x86",
        target_arch = "arm",
        target_arch = "powerpc",
        target_arch = "riscv32"
    ))]
    sys::__NR_mq_timedsend_time64,
    #[cfg(any(
        target_arch = "x86",
        target_arch = "arm",
        target_arch = "powerpc",
        target_arch = "riscv32"
    ))]
    sys::__NR_mq_timedreceive_time64,
    // Every operation of the multiplexer is an IPC one, so it is denied whole.
    #[cfg(any(
        target_arch = "x86",
        target_arch = "s390x",
        target_arch = "powerpc",
        target_arch = "powerpc64"
    ))]
    sys::__NR_ipc,
];
/// Signals whose first argument is the process (thread group) they go to:
/// only this one. A worker could otherwise signal any process of its user,
/// e.g. start the inspector of a Node process with SIGUSR1, wherever its user
/// or Landlock's signal scope (ABI 6) doesn't keep it from them.
const SIGNAL_SYSCALLS: &[u32] = &[
    sys::__NR_kill,
    sys::__NR_tgkill,
    sys::__NR_rt_sigqueueinfo,
    sys::__NR_rt_tgsigqueueinfo,
];
/// No child processes (see clone below). Generic-syscall architectures have
/// only clone.
#[cfg(not(any(
    target_arch = "aarch64",
    target_arch = "riscv32",
    target_arch = "riscv64",
    target_arch = "loongarch64"
)))]
const PROCESS_SYSCALLS: &[u32] = &[sys::__NR_fork, sys::__NR_vfork];
#[cfg(any(
    target_arch = "aarch64",
    target_arch = "riscv32",
    target_arch = "riscv64",
    target_arch = "loongarch64"
))]
const PROCESS_SYSCALLS: &[u32] = &[];

/// Applies the filter to this thread and the threads and programs it starts
/// later. Signals may only go to this process, the one it `exec`s included.
pub fn restrict_worker() -> io::Result<()> {
    let pid = std::process::id();
    let mut instructions = vec![
        load(ARCH),
        equal(native_arch()?, 1, 0),
        ret(DENY),
        load(SYSCALL),
    ];

    // On x86-64, x32 shares the audit architecture but has tagged syscalls.
    #[cfg(all(target_arch = "x86_64", target_pointer_width = "64"))]
    instructions.extend([
        instruction(
            libc::BPF_JMP | libc::BPF_JSET | libc::BPF_K,
            0,
            1,
            sys::__X32_SYSCALL_BIT,
        ),
        ret(DENY),
    ]);

    // io_uring can create sockets without the socket syscall. This filter
    // applies before Node starts, with no inherited ring descriptors.
    instructions.extend([equal(sys::__NR_io_uring_setup, 0, 1), ret(DENY)]);
    for &syscall in DENIED_SYSCALLS
        .iter()
        .chain(IPC_SYSCALLS)
        .chain(PROCESS_SYSCALLS)
    {
        instructions.extend([equal(syscall, 0, 1), ret(DENY)]);
    }

    // Process ids are C ints: no other process has this one's low word, and
    // 0 and negative ids (process groups, every process) don't match it.
    for &syscall in SIGNAL_SYSCALLS {
        instructions.extend([
            equal(syscall, 0, 4),
            load(ARG0),
            equal(pid, 1, 0),
            ret(DENY),
            ret(ALLOW),
        ]);
    }

    // clone3 passes its flags by pointer, which seccomp can't read. Without
    // it, libc starts threads with clone, as under Docker's default profile.
    instructions.extend([equal(sys::__NR_clone3, 0, 1), ret(NO_SUCH_SYSCALL)]);
    // clone may only start threads (the flags are the first argument on every
    // architecture). A thread can't be in a new user namespace, and other new
    // namespaces need capabilities a worker doesn't have.
    instructions.extend([
        equal(sys::__NR_clone, 0, 4),
        load(ARG0),
        instruction(
            libc::BPF_JMP | libc::BPF_JSET | libc::BPF_K,
            0,
            1,
            sys::CLONE_THREAD,
        ),
        ret(ALLOW),
        ret(DENY),
    ]);

    // The legacy multiplexer passes socket parameters by pointer, so seccomp
    // can check the operation number only. Direct Unix socket calls work.
    #[cfg(any(
        target_arch = "x86",
        target_arch = "s390x",
        target_arch = "powerpc",
        target_arch = "powerpc64"
    ))]
    {
        use linux_raw_sys::net::{SYS_SOCKET, SYS_SOCKETPAIR};
        instructions.extend([
            equal(sys::__NR_socketcall, 0, 5),
            load(ARG0),
            equal(SYS_SOCKET, 2, 0),
            equal(SYS_SOCKETPAIR, 1, 0),
            ret(ALLOW),
            ret(UNSUPPORTED_FAMILY),
        ]);
    }

    // Both creation calls share the domain check. Other syscalls keep their
    // existing behavior, including I/O on the inherited coordinator channel.
    instructions.extend([
        equal(sys::__NR_socket, 1, 0),
        equal(sys::__NR_socketpair, 0, 3),
        load(ARG0),
        equal(libc::AF_UNIX as u32, 1, 0),
        ret(UNSUPPORTED_FAMILY),
        ret(ALLOW),
    ]);
    let program = libc::sock_fprog {
        len: u16::try_from(instructions.len()).unwrap(),
        filter: instructions.as_mut_ptr(),
    };
    // SAFETY: program points to the live instruction array with its exact
    // length. The kernel copies the filter during the syscall.
    let result = unsafe {
        libc::syscall(
            libc::SYS_seccomp,
            libc::SECCOMP_SET_MODE_FILTER,
            0_u32,
            &raw const program,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn native_arch() -> io::Result<u32> {
    let little = cfg!(target_endian = "little");
    Ok(match std::env::consts::ARCH {
        "x86_64" => abi::AUDIT_ARCH_X86_64,
        "x86" => abi::AUDIT_ARCH_I386,
        "aarch64" => abi::AUDIT_ARCH_AARCH64,
        "arm" if little => abi::AUDIT_ARCH_ARM,
        "arm" => abi::AUDIT_ARCH_ARMEB,
        "s390x" => abi::AUDIT_ARCH_S390X,
        "powerpc" => abi::AUDIT_ARCH_PPC,
        "powerpc64" if little => abi::AUDIT_ARCH_PPC64LE,
        "powerpc64" => abi::AUDIT_ARCH_PPC64,
        "riscv32" => abi::AUDIT_ARCH_RISCV32,
        "riscv64" => abi::AUDIT_ARCH_RISCV64,
        "loongarch64" => abi::AUDIT_ARCH_LOONGARCH64,
        arch => {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                format!("unsupported seccomp architecture {arch}"),
            ));
        }
    })
}

fn instruction(code: u32, jt: u8, jf: u8, k: u32) -> libc::sock_filter {
    libc::sock_filter {
        code: code as u16,
        jt,
        jf,
        k,
    }
}

fn load(offset: u32) -> libc::sock_filter {
    instruction(libc::BPF_LD | libc::BPF_W | libc::BPF_ABS, 0, 0, offset)
}

fn equal(value: u32, jt: u8, jf: u8) -> libc::sock_filter {
    instruction(libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K, jt, jf, value)
}

fn ret(value: u32) -> libc::sock_filter {
    instruction(libc::BPF_RET | libc::BPF_K, 0, 0, value)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Makes a raw syscall, returning its errno, or `None` if it succeeded.
    fn errno(syscall: u32, flags: usize) -> Option<i32> {
        // SAFETY: getpid has no preconditions.
        let pid = unsafe { libc::getpid() };
        // SAFETY: arguments select no valid target for tracing, fd access,
        // keys, namespaces or IPC objects, and request a zero-length memory
        // transfer.
        let result =
            unsafe { libc::syscall(syscall as libc::c_long, flags, 0_usize, 0_usize, 0_usize) };
        // A process started by mistake exits at once.
        // SAFETY: getpid and _exit have no preconditions.
        if unsafe { libc::getpid() } != pid {
            unsafe { libc::_exit(0) };
        }
        (result == -1).then(|| io::Error::last_os_error().raw_os_error().unwrap())
    }

    #[test]
    fn denies_what_a_worker_never_needs() {
        // The policy applies only to this new thread, so the test runner can
        // continue without the worker restrictions.
        std::thread::spawn(|| {
            rustix::thread::set_no_new_privs(true).unwrap();
            restrict_worker().unwrap();
            for &syscall in DENIED_SYSCALLS.iter().chain(IPC_SYSCALLS) {
                assert_eq!(
                    errno(syscall, usize::MAX),
                    Some(libc::EPERM),
                    "syscall {syscall}"
                );
            }
            // vfork would share this stack if allowed, so only fork is tried.
            if let Some(&fork) = PROCESS_SYSCALLS.first() {
                assert_eq!(errno(fork, 0), Some(libc::EPERM), "fork");
            }
            let user_namespace = sys::CLONE_NEWUSER as usize;
            assert_eq!(errno(sys::__NR_unshare, user_namespace), Some(libc::EPERM));
            assert_eq!(errno(sys::__NR_clone, user_namespace), Some(libc::EPERM));
            assert_eq!(
                errno(sys::__NR_clone, libc::SIGCHLD as usize),
                Some(libc::EPERM)
            );
            assert_eq!(errno(sys::__NR_clone3, 0), Some(libc::ENOSYS));
            // Signals only to this process (signal 0 checks for permission).
            // SAFETY: getpid, getppid and gettid have no preconditions.
            let (pid, parent, tid) = unsafe { (libc::getpid(), libc::getppid(), libc::gettid()) };
            let signal = |syscall: u32, args: [i64; 3]| {
                // SAFETY: signal 0 is delivered to no one, and a null
                // siginfo is only read for a signal that is sent.
                let result = unsafe {
                    libc::syscall(syscall as libc::c_long, args[0], args[1], args[2], 0_usize)
                };
                (result == -1).then(|| io::Error::last_os_error().raw_os_error().unwrap())
            };
            let (pid, parent, tid) = (i64::from(pid), i64::from(parent), i64::from(tid));
            assert_eq!(signal(sys::__NR_kill, [pid, 0, 0]), None);
            assert_eq!(signal(sys::__NR_tgkill, [pid, tid, 0]), None);
            for target in [parent, 0, -1, -parent] {
                assert_eq!(
                    signal(sys::__NR_kill, [target, 0, 0]),
                    Some(libc::EPERM),
                    "kill {target}"
                );
            }
            assert_eq!(
                signal(sys::__NR_tgkill, [parent, parent, 0]),
                Some(libc::EPERM)
            );
            assert_eq!(
                signal(sys::__NR_rt_sigqueueinfo, [parent, 0, 0]),
                Some(libc::EPERM)
            );
            assert_eq!(
                signal(sys::__NR_rt_tgsigqueueinfo, [parent, parent, 0]),
                Some(libc::EPERM)
            );
            // Threads still start: libc falls back from clone3 to clone.
            std::thread::spawn(|| ()).join().unwrap();
        })
        .join()
        .unwrap();
    }
}
