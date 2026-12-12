// Darwin's same-volume exchange keeps the installed bundle present at all times.
// Called only by the managed updater after the application has actually exited.
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>

static int owned_directory(const char *path) {
    struct stat s;
    return lstat(path, &s) == 0 && S_ISDIR(s.st_mode) && s.st_uid == getuid();
}

int main(int argc, char **argv) {
    if (argc != 3 || !owned_directory(argv[1]) || !owned_directory(argv[2])) return 64;
    if (renamex_np(argv[1], argv[2], RENAME_SWAP)) {
        perror("VCPChat bundle exchange");
        return 1;
    }
    return 0;
}
