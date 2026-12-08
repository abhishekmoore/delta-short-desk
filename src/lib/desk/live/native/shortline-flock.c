#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/vfs.h>
#include <unistd.h>
#include <signal.h>

/* Holds the state directory fd and an exclusive flock on management-token.lock.
   Token reads and writes use openat/renameat on that fd, not a later path lookup.
   Prints "HELD <lockdev> <lockino> <fstype> <dirdev> <dirino>".
   Does not chmod an existing file into compliance. A bad mode, owner, symlink,
   or non-regular file is a failure, not a repair.
   Stdin commands: PING, READ, WRITE <len>\\n<bytes>. EOF releases the lock. */

static const char LOCK_NAME[] = "management-token.lock";
static const char TOKEN_NAME[] = "management-token.json";
#define MAX_TOKEN (1024 * 1024)

static int write_all(int fd, const void *buf, size_t n) {
  const unsigned char *p = buf;
  size_t got = 0;
  while (got < n) {
    ssize_t w = write(fd, p + got, n - got);
    if (w < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    got += (size_t)w;
  }
  return 0;
}

static int read_full(int fd, void *buf, size_t n) {
  unsigned char *p = buf;
  size_t got = 0;
  while (got < n) {
    ssize_t r = read(fd, p + got, n - got);
    if (r == 0) return -1;
    if (r < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    got += (size_t)r;
  }
  return 0;
}

static int read_line(char *out, size_t cap) {
  size_t n = 0;
  while (n + 1 < cap) {
    char c;
    ssize_t r = read(STDIN_FILENO, &c, 1);
    if (r == 0) return -1;
    if (r < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (c == '\n') {
      out[n] = 0;
      return 0;
    }
    out[n++] = c;
  }
  return -1;
}

static int owned_mode(const struct stat *st, mode_t mode, int reg) {
  if (reg && !S_ISREG(st->st_mode)) return 0;
  if (!reg && !S_ISDIR(st->st_mode)) return 0;
  if (st->st_uid != geteuid()) return 0;
  if ((st->st_mode & 0777) != mode) return 0;
  if (reg && st->st_nlink != 1) return 0;
  return 1;
}

static int say(const char *text) {
  size_t n = strlen(text);
  return write_all(STDOUT_FILENO, text, n);
}

static int open_lock(int dirfd) {
  int fd = openat(dirfd, LOCK_NAME, O_RDWR | O_NOFOLLOW | O_CLOEXEC);
  if (fd >= 0) return fd;
  if (errno != ENOENT) return -1;
  fd = openat(dirfd, LOCK_NAME, O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (fd < 0) return -1;
  /* fchmod applies only to the descriptor this process just created. */
  if (fchmod(fd, 0600) != 0) {
    close(fd);
    unlinkat(dirfd, LOCK_NAME, 0);
    return -1;
  }
  return fd;
}

/* 1 present and valid, 0 absent, -1 symlink or wrong owner/mode. */
static int token_ok(int dirfd) {
  struct stat st;
  if (fstatat(dirfd, TOKEN_NAME, &st, AT_SYMLINK_NOFOLLOW) != 0) return errno == ENOENT ? 0 : -1;
  if (!owned_mode(&st, 0600, 1)) return -1;
  return 1;
}

static void cmd_read(int dirfd) {
  int fd = openat(dirfd, TOKEN_NAME, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  if (fd < 0) {
    say(errno == ENOENT ? "ABSENT\n" : "BAD\n");
    if (errno != ENOENT) exit(9);
    return;
  }
  struct stat st;
  if (fstat(fd, &st) != 0 || !owned_mode(&st, 0600, 1) || st.st_size < 0 || st.st_size > MAX_TOKEN) {
    close(fd);
    say("BAD\n");
    exit(9);
  }
  size_t n = (size_t)st.st_size;
  char *buf = n ? malloc(n) : NULL;
  if (n && !buf) {
    close(fd);
    say("BAD\n");
    exit(9);
  }
  if (n && read_full(fd, buf, n) != 0) {
    free(buf);
    close(fd);
    say("BAD\n");
    exit(9);
  }
  close(fd);
  char header[64];
  int wrote = snprintf(header, sizeof header, "DATA %zu\n", n);
  if (wrote < 0 || (size_t)wrote >= sizeof header || say(header) != 0 || (n && write_all(STDOUT_FILENO, buf, n) != 0)) {
    free(buf);
    exit(9);
  }
  free(buf);
}

static void cmd_write(int dirfd, size_t n, const unsigned char *buf) {
  if (token_ok(dirfd) < 0) {
    say("BAD\n");
    exit(9);
  }
  static unsigned seq = 1;
  char tmp[64];
  int named = snprintf(tmp, sizeof tmp, ".mttoken.%d.%u", (int)getpid(), seq++);
  if (named < 0 || (size_t)named >= sizeof tmp) {
    say("BAD\n");
    exit(9);
  }
  int fd = openat(dirfd, tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (fd < 0 || fchmod(fd, 0600) != 0) {
    if (fd >= 0) close(fd);
    say("BAD\n");
    exit(9);
  }
  if ((n && write_all(fd, buf, n) != 0) || fsync(fd) != 0) {
    close(fd);
    unlinkat(dirfd, tmp, 0);
    say("BAD\n");
    exit(9);
  }
  close(fd);
  if (renameat(dirfd, tmp, dirfd, TOKEN_NAME) != 0 || fsync(dirfd) != 0) {
    unlinkat(dirfd, tmp, 0);
    say("BAD\n");
    exit(9);
  }
  say("OK\n");
}

static int parse_write_len(const char *line, unsigned long *out) {
  static const char prefix[] = "WRITE ";
  if (strncmp(line, prefix, sizeof prefix - 1) != 0) return 0;
  const char *p = line + (sizeof prefix - 1);
  if (*p < '0' || *p > '9') return 0;
  errno = 0;
  char *end = NULL;
  unsigned long n = strtoul(p, &end, 10);
  if (errno != 0 || end == p || *end != '\0') return 0;
  *out = n;
  return 1;
}

int main(int argc, char **argv) {
  if (prctl(PR_SET_PDEATHSIG, SIGTERM) != 0) return 2;
  if (getppid() == 1) return 2;
  if (argc != 2) return 2;
  int dirfd = open(argv[1], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (dirfd < 0) return 3;
  struct stat dir;
  if (fstat(dirfd, &dir) != 0) return 5;
  if (!owned_mode(&dir, 0700, 0)) return 7;
  struct statfs fs;
  if (fstatfs(dirfd, &fs) != 0) return 6;
  if ((long)fs.f_type == 0x6969) return 8;
  int lockfd = open_lock(dirfd);
  if (lockfd < 0) return 3;
  struct stat lock;
  if (fstat(lockfd, &lock) != 0) return 5;
  if (!owned_mode(&lock, 0600, 1)) return 7;
  if (flock(lockfd, LOCK_EX | LOCK_NB) != 0) return 4;
  if (fstat(lockfd, &lock) != 0) return 5;
  if (!owned_mode(&lock, 0600, 1)) return 7;
  if (fstatfs(lockfd, &fs) != 0) return 6;
  if ((long)fs.f_type == 0x6969) return 8;
  char held[160];
  int held_n = snprintf(held, sizeof held, "HELD %llu %llu %ld %llu %llu\n",
                        (unsigned long long)lock.st_dev, (unsigned long long)lock.st_ino, (long)fs.f_type,
                        (unsigned long long)dir.st_dev, (unsigned long long)dir.st_ino);
  if (held_n < 0 || (size_t)held_n >= sizeof held || say(held) != 0) return 9;
  for (;;) {
    char line[128];
    if (read_line(line, sizeof line) != 0) return 0;
    if (fstat(lockfd, &lock) != 0 || !owned_mode(&lock, 0600, 1)) {
      say("BAD\n");
      return 9;
    }
    if (fstat(dirfd, &dir) != 0 || !owned_mode(&dir, 0700, 0)) {
      say("BAD\n");
      return 9;
    }
    if (strcmp(line, "PING") == 0) {
      if (say("OK\n") != 0) return 9;
      continue;
    }
    if (strcmp(line, "READ") == 0) {
      cmd_read(dirfd);
      continue;
    }
    unsigned long len = 0;
    if (parse_write_len(line, &len)) {
      if (len > MAX_TOKEN) {
        say("BAD\n");
        return 9;
      }
      unsigned char *buf = len ? malloc(len) : NULL;
      if (len && !buf) {
        say("BAD\n");
        return 9;
      }
      if (len && read_full(STDIN_FILENO, buf, len) != 0) {
        free(buf);
        return 9;
      }
      cmd_write(dirfd, (size_t)len, buf);
      free(buf);
      continue;
    }
    say("BAD\n");
    return 9;
  }
}
