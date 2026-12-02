/* What an io_uring benchmark does on stdout while its requests are in flight,
 * for tests/disk-latency.test.ts: loaded with LD_PRELOAD into a dynamic build
 * of disk_read_io_uring or disk_write_io_uring, it writes one letter per call,
 * in the order the calls are made, to the file RING_TRACE names: `E` for each
 * io_uring_enter (made through syscall(2)), `W` for each write(2) to stdout.
 * From the first `E` to the last, the ring has requests submitted; a `W`
 * between them is a write to stdout inside some request's time.
 *
 *     cc -shared -fPIC -o ring-trace.so tests/ring-trace.c -ldl
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdlib.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <unistd.h>

static ssize_t (*real_write)(int, const void *, size_t);
static long (*real_syscall)(long, ...);
static int trace_fd = -2;

static void mark(char letter) {
    if (real_write == NULL) real_write = (ssize_t (*)(int, const void *, size_t))dlsym(RTLD_NEXT, "write");
    if (trace_fd == -2) {
        const char *path = getenv("RING_TRACE");
        trace_fd = path == NULL ? -1 : open(path, O_WRONLY | O_CREAT | O_TRUNC | O_APPEND | O_CLOEXEC, 0600);
    }
    if (trace_fd >= 0) (void)real_write(trace_fd, &letter, 1);
}

ssize_t write(int fd, const void *buf, size_t count) {
    if (real_write == NULL) real_write = (ssize_t (*)(int, const void *, size_t))dlsym(RTLD_NEXT, "write");
    if (fd == STDOUT_FILENO) mark('W');
    return real_write(fd, buf, count);
}

long syscall(long number, ...) {
    if (real_syscall == NULL) real_syscall = (long (*)(long, ...))dlsym(RTLD_NEXT, "syscall");
    va_list ap;
    va_start(ap, number);
    long a = va_arg(ap, long), b = va_arg(ap, long), c = va_arg(ap, long);
    long d = va_arg(ap, long), e = va_arg(ap, long), f = va_arg(ap, long);
    va_end(ap);
    if (number == __NR_io_uring_enter) mark('E');
    return real_syscall(number, a, b, c, d, e, f);
}
