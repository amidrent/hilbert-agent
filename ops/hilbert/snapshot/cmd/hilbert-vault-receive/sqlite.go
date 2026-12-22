package main

/*
#cgo pkg-config: sqlite3
#include <sqlite3.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <fcntl.h>

static long long millis(void) {
 struct timespec t;
 clock_gettime(CLOCK_MONOTONIC, &t);
 return t.tv_sec * 1000LL + t.tv_nsec / 1000000;
}
typedef struct { long long deadline; int fd; } budget;
static int progress(void *arg) {
 budget *b = arg;
 return millis() >= b->deadline;
}
static int check(sqlite3 *db, budget *b, const char *sql, const char *expected) {
 // The offline full-image check scans every page (unlike a search).
 b->deadline = millis() + (strcmp(sql,"PRAGMA integrity_check(1)")==0 ? 10000 : 2000);
 sqlite3_stmt *s = NULL;
 int ok = sqlite3_prepare_v2(db,sql,-1,&s,NULL)==SQLITE_OK;
 if (ok && sqlite3_bind_parameter_count(s))
   ok = sqlite3_bind_text(s,1,"Hilbert",-1,SQLITE_STATIC)==SQLITE_OK;
 ok = ok && sqlite3_step(s)==SQLITE_ROW && sqlite3_column_text(s,0) &&
   strcmp((const char*)sqlite3_column_text(s,0),expected)==0 && sqlite3_step(s)==SQLITE_DONE;
 // Evict between scans, not inside a scan: evicting the hot UNIQUE
 // index during integrity_check turns every lookup into a disk read.
 return sqlite3_finalize(s)==SQLITE_OK && ok && millis() < b->deadline &&
   posix_fadvise(b->fd,0,0,POSIX_FADV_DONTNEED)==0;
}
static int validate(const char *uri, int fd) {
 sqlite3 *db = NULL;
 sqlite3_hard_heap_limit64(16*1024*1024);
 int rc = sqlite3_open_v2(uri,&db,SQLITE_OPEN_URI|SQLITE_OPEN_READONLY|SQLITE_OPEN_NOMUTEX,NULL);
 if (rc != SQLITE_OK) {sqlite3_close(db); return 0;}
 sqlite3_limit(db, SQLITE_LIMIT_LENGTH, 4*1024*1024);
 budget b = { .fd=fd };
 sqlite3_progress_handler(db,1000,progress,&b);
 int ok = sqlite3_db_readonly(db,"main")==1 &&
   sqlite3_exec(db,"PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA mmap_size=0;"
      "PRAGMA cache_size=-2048; PRAGMA temp_store=MEMORY;",NULL,NULL,NULL)==SQLITE_OK &&
   check(db,&b,"PRAGMA user_version","4") &&
   check(db,&b,"PRAGMA journal_mode","delete") &&
   check(db,&b,"PRAGMA integrity_check(1)","ok") &&
   check(db,&b,"SELECT count(*) FROM sqlite_schema WHERE name='sb_fts' AND lower(sql) LIKE '%using fts5%'","1") &&
   check(db,&b,"SELECT EXISTS(SELECT 1 FROM sb_vectors) OR EXISTS(SELECT 1 FROM sb_items "
       "WHERE project IS NOT 'shared' OR visibility IS NOT 'public')","0") &&
   check(db,&b,"SELECT typeof(bm25(sb_fts)) FROM sb_fts JOIN sb_items i ON i.rowid=sb_fts.rowid "
       "WHERE sb_fts MATCH ? ORDER BY bm25(sb_fts),i.rowid LIMIT 1","real");
 return sqlite3_close(db)==SQLITE_OK && ok;
}
*/
import "C"

import (
	"net/url"
	"os"
	"unsafe"
)

func validateSQLite(path string, f *os.File) bool {
	// immutable=1 can mask WAL mode. Require rollback-journal read/write
	// versions in the actual on-disk SQLite header before opening it.
	var versions [2]byte
	if _, err := f.ReadAt(versions[:], 18); err != nil || versions != [2]byte{1, 1} {
		return false
	}
	u := url.URL{Scheme: "file", Path: path, RawQuery: "mode=ro&immutable=1"}
	uri := C.CString(u.String())
	defer C.free(unsafe.Pointer(uri))
	return C.validate(uri, C.int(f.Fd())) == 1
}
