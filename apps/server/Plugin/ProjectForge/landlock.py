"""Linux x86-64 launcher for hosts without mount/user namespaces.

Entered with isolated Python, an empty environment and a fresh snapshot cwd.
The same Node flags, resource ceilings and thread-only BPF apply as for bwrap.
Deny all other system calls by default. Never run the payload on setup failure.
"""
import ctypes as c
import errno
import os
import sys

libc = c.CDLL(None, use_errno=True)
sec = c.CDLL("libseccomp.so.2")
sec.seccomp_init.restype = c.c_void_p
sec.seccomp_rule_add.argtypes = [c.c_void_p, c.c_uint32, c.c_int, c.c_uint]
sec.seccomp_load.argtypes = [c.c_void_p]


def checked(value):
    if value < 0:
        raise OSError("isolation unavailable")
    return value


def confine():
    if os.uname().machine != "x86_64" or libc.syscall(444, 0, 0, 1) < 3:
        raise OSError("Landlock ABI 3 required")
    checked(libc.prctl(38, 1, 0, 0, 0))  # PR_SET_NO_NEW_PRIVS
    # ABI 3 includes REFER and TRUNCATE; no write, device or creation grants.
    access = c.c_uint64((1 << 15) - 1)
    rules = checked(libc.syscall(444, c.byref(access), 8, 0))
    execute, read, listing = 1, 4, 8
    for name in [".", "/dev/null", sys.argv[1], *sys.argv[2:sys.argv.index("--")]]:
        rights = read | (listing if name == "." else execute if name in (sys.argv[1], "/lib64/ld-linux-x86-64.so.2") else 0)
        fd = os.open(name, os.O_PATH | os.O_CLOEXEC)
        try:
            rule = (c.c_uint64 * 2)(rights, fd)
            checked(libc.syscall(445, rules, 1, c.byref(rule), 0))
        finally:
            os.close(fd)
    checked(libc.syscall(446, rules, 0))
    os.close(rules)
    # Reuse the host filter, including clone3 fallback and CLONE_THREAD check.
    raw = sys.stdin.buffer.read(32769)
    if not raw or len(raw) % 8 or len(raw) > 32768:
        raise OSError("invalid filter")
    buf = c.create_string_buffer(raw)
    prog = (c.c_void_p * 2)(len(raw) // 8, c.addressof(buf))
    checked(libc.prctl(22, 2, c.byref(prog), 0, 0))
    # No sockets, signal delivery to other processes, cross-process access,
    # SysV IPC, metadata changes, namespaces or descriptor transfer.
    ctx = sec.seccomp_init(0x50000 | errno.EPERM)
    if not ctx:
        raise OSError("seccomp unavailable")
    for syscall in """
        read write readv writev close lseek pread64 open openat access faccessat
        stat fstat lstat newfstatat statx readlink readlinkat getdents64 getcwd
        mmap munmap mremap brk mprotect madvise mlock munlock
        rt_sigaction rt_sigprocmask rt_sigreturn sigaltstack rt_sigtimedwait
        arch_prctl set_tid_address set_robust_list rseq futex clone execve exit exit_group
        getpid gettid getppid getuid geteuid getgid getegid getgroups getrandom
        uname sysinfo getrlimit prlimit64 getrusage times clock_gettime clock_getres
        gettimeofday time nanosleep clock_nanosleep sched_yield sched_getaffinity sched_getparam sched_getscheduler
        fcntl dup dup2 dup3 getsockname getsockopt ioctl getpeername shutdown pipe pipe2 poll ppoll select pselect6 eventfd2
        epoll_create1 epoll_ctl epoll_wait epoll_pwait epoll_pwait2
        timerfd_create timerfd_settime restart_syscall membarrier
    """.split():
        nr = checked(sec.seccomp_syscall_resolve_name(syscall.encode()))
        checked(sec.seccomp_rule_add(ctx, 0x7fff0000, nr, 0))
    # Do not let the outer policy turn glibc's clone3 fallback into EPERM.
    checked(sec.seccomp_rule_add(ctx, 0x50000 | errno.ENOSYS, 435, 0))
    checked(sec.seccomp_load(ctx))


try:
    confine()
    os.execve(sys.argv[1], [sys.argv[1], "--openssl-config=/dev/null", *sys.argv[sys.argv.index("--")+1:]], {"LANG": "C.UTF-8"})
except Exception:
    os._exit(125)
