#define _GNU_SOURCE
#include <fcntl.h>
#include <stdio.h>
#include <sys/file.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/vfs.h>
#include <unistd.h>
#include <signal.h>

/* Holds an exclusive non-blocking flock until stdin closes.
   Prints "HELD <dev> <ino> <fstype>" or exits non-zero.
   PDEATHSIG releases the lock if the parent dies. */
int main(int argc, char **argv) {
  if (prctl(PR_SET_PDEATHSIG, SIGTERM) != 0) return 2;
  if (getppid() == 1) return 2;
  if (argc != 2) return 2;
  int fd = open(argv[1], O_RDWR | O_NOFOLLOW | O_CLOEXEC);
  if (fd < 0) return 3;
  if (flock(fd, LOCK_EX | LOCK_NB) != 0) return 4;
  struct stat st;
  if (fstat(fd, &st) != 0) return 5;
  struct statfs fs;
  if (fstatfs(fd, &fs) != 0) return 6;
  printf("HELD %llu %llu %ld\n",
         (unsigned long long)st.st_dev,
         (unsigned long long)st.st_ino,
         (long)fs.f_type);
  fflush(stdout);
  char buf[64];
  while (read(STDIN_FILENO, buf, sizeof buf) > 0) {
  }
  return 0;
}
