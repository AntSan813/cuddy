/*
 * A process that holds a SQLite ledger open the ways a /proc look can miss:
 * "thread" opens it on a worker thread and lets the main thread exit (its
 * /proc/<pid>/fd can't be read, its task's can); "private" makes itself
 * non-dumpable (none of its descriptors can be read). Prints "ready", then
 * on a line inserts 2 into t, prints "wrote", and closes on the next.
 * Built by tests/ledger-holders.test.ts (Codex's thread-holder.c).
 */
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <unistd.h>
typedef struct sqlite3 sqlite3;
extern int sqlite3_open(const char *, sqlite3 **);
extern int sqlite3_exec(sqlite3 *, const char *, void *, void *, char **);
extern int sqlite3_close(sqlite3 *);
static char *path;
static void *worker(void *unused) {
  sqlite3 *db = 0;
  char line[64];
  (void)unused;
  if (sqlite3_open(path, &db)) return (void *)1;
  usleep(100000);
  printf("ready\n");
  fflush(stdout);
  if (fgets(line, sizeof(line), stdin)) {
    sqlite3_exec(db, "INSERT INTO t VALUES (2)", 0, 0, 0);
    printf("wrote\n");
    fflush(stdout);
  }
  fgets(line, sizeof(line), stdin);
  sqlite3_close(db);
  return 0;
}
int main(int argc, char **argv) {
  if (argc < 3) return 2;
  path = argv[1];
  if (!strcmp(argv[2], "private")) prctl(PR_SET_DUMPABLE, 0);
  if (!strcmp(argv[2], "thread")) {
    pthread_t thread;
    pthread_create(&thread, 0, worker, 0);
    pthread_exit(0);
  }
  worker(0);
  return 0;
}
