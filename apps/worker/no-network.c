/*
 * no-network: runs a program that cannot open a network socket. The worker starts every security
 * scanner through it (apps/worker/src/security/scanner.ts): a scanner reads code nobody has vetted,
 * and one taken over by such a file must not be able to send the repository anywhere.
 *
 *   - socket() is refused (EACCES) for every family but AF_UNIX, which reaches nothing outside the
 *     container;
 *   - io_uring_setup() is refused (ENOSYS): io_uring can open a socket without calling socket();
 *   - a call made the 32-bit way or the x32 way ends the process: their numbers differ, so a
 *     filter by number would not hold.
 *
 * It is built for linux/amd64 and linux/arm64, the platforms of the worker image, with the same
 * filter: only the machine's own 64-bit calls are taken. On amd64 the 32-bit way is int 0x80
 * (AUDIT_ARCH_I386), and x32's calls carry __X32_SYSCALL_BIT. On arm64 the 32-bit way is a 32-bit
 * (AArch32) program, on a processor that runs one (AUDIT_ARCH_ARM), and a number that high is no
 * call at all, ended the same way. socket and io_uring_setup are named by the machine's own
 * numbers (sys/syscall.h): 41 and 425 on amd64, 198 and 425 on arm64.
 *
 * The filter is a seccomp filter: it needs no privilege (PR_SET_NO_NEW_PRIVS first), stays on the
 * program and everything it starts, and cannot be taken off.
 *
 * Exit 70, with a line on standard error, when the filter cannot be installed: the program is not
 * run. 64: nothing to run. 126 or 127: the program could not be started, as a shell says it.
 * `no-network --check` installs the filter and exits 0 without running anything.
 *
 * Built in the worker image (apps/worker/Dockerfile) with gcc -O2 -Wall -Wextra -Werror.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>

/* The machine's own 64-bit calls, as seccomp names their architecture. */
#if defined(__x86_64__)
#define NATIVE_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define NATIVE_ARCH AUDIT_ARCH_AARCH64
#else
#error "no-network is written for linux/amd64 and linux/arm64, the platforms the worker image is built for"
#endif
/* Step 10 reads the socket's family as the low half of the first argument. */
#if __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__
#error "no-network is written for a little-endian machine"
#endif

int main(int argc, char **argv) {
  struct sock_filter filter[] = {
      /* 0: the architecture the call was made for. */
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
      /* 1: the machine's own (x86_64, or aarch64) goes on to 3; anything else (the 32-bit way) to 2. */
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NATIVE_ARCH, 1, 0),
      /* 2 */ BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
      /* 3: the call's number. */
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
      /* 4: the x32 way (__X32_SYSCALL_BIT set; on arm64, no call at all) to 5; the rest on to 6. */
      BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000u, 0, 1),
      /* 5 */ BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
      /* 6: io_uring_setup to 7; the rest on to 8. */
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_io_uring_setup, 0, 1),
      /* 7 */ BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (ENOSYS & SECCOMP_RET_DATA)),
      /* 8: socket to 10; any other call to 9. */
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socket, 1, 0),
      /* 9 */ BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
      /* 10: the family, as the kernel reads it (an int: the low half of the first argument, on a little-endian machine). */
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
      /* 11: AF_UNIX to 12; any other family to 13. */
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, 0, 1),
      /* 12 */ BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
      /* 13 */ BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EACCES & SECCOMP_RET_DATA)),
  };
  struct sock_fprog prog = {.len = (unsigned short)(sizeof(filter) / sizeof(filter[0])), .filter = filter};
  if (argc < 2) {
    fputs("no-network: nothing to run\n", stderr);
    return 64;
  }
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 || prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog) != 0) {
    fprintf(stderr, "no-network: the filter could not be installed: %s\n", strerror(errno));
    return 70;
  }
  if (argc == 2 && strcmp(argv[1], "--check") == 0) return 0;
  execvp(argv[1], argv + 1);
  /* Kept before anything else can change it: fprintf may set errno. */
  int failed = errno;
  fprintf(stderr, "no-network: %s: %s\n", argv[1], strerror(failed));
  return failed == ENOENT ? 127 : 126;
}
