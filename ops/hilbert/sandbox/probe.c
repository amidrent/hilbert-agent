// Statically linked on the worker. No interpreter, dynamic loader or host /usr.
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/prctl.h>
#include <sys/statvfs.h>
#include <unistd.h>

int main(int argc, char **argv) {
    (void)argv;
    struct statvfs tmp;
    char c;
    int input = open("/input", O_RDONLY);
    if (argc != 1 || prctl(PR_GET_NO_NEW_PRIVS,0,0,0,0) != 1 || getpid() > 2 ||
        read(input,&c,1) != 1 || c != '{' || statvfs("/tmp", &tmp) ||
        tmp.f_blocks * tmp.f_frsize > 4194304 || getenv("HOME") || getenv("ASSISTANT_BEARER")) return 1;
    if (open("/input",O_WRONLY) >= 0 || (errno != EROFS && errno != EACCES)) return 2;
    if (open("/home",O_RDONLY) >= 0 || errno != ENOENT || open("/run/credentials",O_RDONLY) >= 0 || errno != ENOENT) return 3;
    struct sockaddr_in dst = {.sin_family=AF_INET, .sin_port=htons(443)};
    inet_pton(AF_INET,"192.0.2.1",&dst.sin_addr);
    int fd = socket(AF_INET, SOCK_STREAM|SOCK_NONBLOCK, 0);
    if (fd < 0 || connect(fd,(struct sockaddr*)&dst,sizeof dst) == 0 || errno != ENETUNREACH) return 4;
    execl("/bin/sh","sh","-c","exit 1",(char*)NULL);
    if (errno != ENOENT) return 5;
    puts("RO_OK CREDENTIAL_DENIED WRITE_DENIED EGRESS_DENIED UNKNOWN_DENIED");
    return 0;
}
