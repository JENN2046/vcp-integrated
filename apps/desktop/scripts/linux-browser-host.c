// Chrome uses little-endian framed stdin/stdout on supported Linux targets.
// The host handles a local challenge only. No network, browser or desktop credentials.
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <openssl/hmac.h>
#include <openssl/sha.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

static bool transfer(int fd, void *data, size_t size, bool writing) {
    unsigned char *p = data;
    while (size) {
        ssize_t n = writing ? write(fd, p, size) : read(fd, p, size);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
        p += n;
        size -= n;
    }
    return true;
}

static bool send_frame(int to, void *data, uint32_t len) {
    return transfer(to, &len, sizeof len, true) && transfer(to, data, len, true);
}

static bool relay(int from, int to) {
    uint32_t n;
    unsigned char buf[65536];
    return transfer(from, &n, sizeof n, false) && n && n <= sizeof buf &&
        transfer(from, buf, n, false) && send_frame(to, buf, n);
}

static bool owned(struct stat *s) {
    return s->st_uid == getuid() && !(s->st_mode & 0077);
}

static bool bind_desktop(int fd) {
    uint32_t n;
    char msg[256] = {0}, challenge[65] = {0}, proof[65];
    int used = 0;
    if (!transfer(fd, &n, sizeof n, false) || !n || n >= sizeof msg ||
        !transfer(fd, msg, n, false) ||
        sscanf(msg, "{\"type\":\"challenge\",\"challenge\":\"%64[0-9a-f]\"}%n", challenge, &used) != 1 ||
        used != (int)n || strlen(challenge) != 64) return false;
    struct stat info;
    unsigned char key[32], digest[32];
    int file = open("channel.key", O_NOFOLLOW | O_RDONLY | O_NONBLOCK);
    if (file < 0) return false;
    bool ok = !fstat(file, &info) && S_ISREG(info.st_mode) && owned(&info) &&
        info.st_nlink == 1 && info.st_size == sizeof key &&
        transfer(file, key, sizeof key, false) &&
        HMAC(EVP_sha256(), key, sizeof key, (unsigned char *)challenge, 64, digest, NULL);
    close(file);
    OPENSSL_cleanse(key, sizeof key);
    if (!ok) return false;
    for (int i=0; i<32; ++i) snprintf(proof + 2*i, 3, "%02x", digest[i]);
    int len = snprintf(msg, sizeof msg, "{\"type\":\"bind\",\"proof\":\"%s\"}", proof);
    return send_frame(fd, msg, len);
}

int main(int argc, char **argv) {
    signal(SIGPIPE, SIG_IGN);
    alarm(5);
    struct stat s;
    char path[PATH_MAX], id[33] = {0}, origin[80];
    if (argc < 2 || !realpath("/proc/self/exe", path)) return 2;
    char *slash = strrchr(path, '/');
    if (!slash) return 2;
    *slash = 0;
    if (chdir(path) || stat(".", &s) || !owned(&s) || !realpath("extension", path)) return 2;
    unsigned char hash[32];
    if (!SHA256((unsigned char *)path, strlen(path), hash)) return 2;
    for (int i=0; i<16; ++i) {
        id[2*i] = 'a' + (hash[i] >> 4);
        id[2*i+1] = 'a' + (hash[i] & 15);
    }
    snprintf(origin, sizeof origin, "chrome-extension://%s/", id);
    if (strcmp(argv[1], origin) || lstat("share.sock", &s) || !S_ISSOCK(s.st_mode) || !owned(&s)) return 2;
    struct sockaddr_un addr = {.sun_family=AF_UNIX, .sun_path="share.sock"};
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0 || connect(fd, (struct sockaddr *)&addr, sizeof addr) || !bind_desktop(fd)) return 3;
    alarm(0);
    struct pollfd streams[] = {{STDIN_FILENO, POLLIN, 0}, {fd, POLLIN, 0}};
    for (;;) {
        int count = poll(streams, 2, -1);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) return 0;
        for (int i=0; i<2; ++i) {
            if (!streams[i].revents) continue;
            if (!(streams[i].revents & POLLIN)) return 0;
            alarm(5);
            if (!relay(streams[i].fd, i ? STDOUT_FILENO : fd)) return 0;
            alarm(0);
        }
    }
}
