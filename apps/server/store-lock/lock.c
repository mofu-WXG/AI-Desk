#define _DARWIN_C_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

enum {
    exit_ok = 0,
    exit_error = 10,
    exit_invalid_file = 11,
    exit_hardlink = 12,
    exit_owner = 13,
    exit_replaced = 14,
    exit_busy = 20,
};

static volatile sig_atomic_t stop_requested = 0;

static void handle_stop_signal(int signo) {
    (void)signo;
    stop_requested = 1;
}

static bool is_valid_filename(const char *name) {
    if (name == NULL || name[0] == '\0') return false;
    if (strcmp(name, ".") == 0 || strcmp(name, "..") == 0) return false;
    if (strchr(name, '/') != NULL) return false;
    return true;
}

static int open_dir_nofollow(const char *abs_dir) {
    if (abs_dir == NULL || abs_dir[0] != '/') return -1;
    int dir_fd = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (dir_fd < 0) return -1;

    const char *cursor = abs_dir + 1;
    while (*cursor != '\0') {
        while (*cursor == '/') cursor++;
        if (*cursor == '\0') break;
        const char *slash = strchr(cursor, '/');
        size_t len = slash == NULL ? strlen(cursor) : (size_t)(slash - cursor);
        if (len == 0 || len >= 256) {
            close(dir_fd);
            return -1;
        }
        char component[256];
        memcpy(component, cursor, len);
        component[len] = '\0';
        if (strcmp(component, ".") == 0 || strcmp(component, "..") == 0) {
            close(dir_fd);
            return -1;
        }
        int next_fd = openat(dir_fd, component, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        close(dir_fd);
        if (next_fd < 0) return -1;
        dir_fd = next_fd;
        cursor += len;
    }

    struct stat info;
    if (fstat(dir_fd, &info) != 0 || !S_ISDIR(info.st_mode)) {
        close(dir_fd);
        return -1;
    }
    return dir_fd;
}

int main(int argc, char **argv) {
    if (argc != 3) return exit_error;
    const char *abs_dir = argv[1];
    const char *lock_name = argv[2];
    if (!is_valid_filename(lock_name)) return exit_error;

    signal(SIGPIPE, SIG_IGN);
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = handle_stop_signal;
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);

    int dir_fd = open_dir_nofollow(abs_dir);
    if (dir_fd < 0) return exit_error;

    int lock_fd = openat(dir_fd, lock_name, O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (lock_fd < 0) {
        int err = errno;
        close(dir_fd);
        return err == ELOOP ? exit_invalid_file : exit_error;
    }

    struct stat pre_st;
    if (fstat(lock_fd, &pre_st) != 0) {
        close(lock_fd);
        close(dir_fd);
        return exit_error;
    }
    if (!S_ISREG(pre_st.st_mode)) {
        close(lock_fd);
        close(dir_fd);
        return exit_invalid_file;
    }
    if (pre_st.st_nlink != 1) {
        close(lock_fd);
        close(dir_fd);
        return exit_hardlink;
    }
    if (pre_st.st_uid != geteuid()) {
        close(lock_fd);
        close(dir_fd);
        return exit_owner;
    }

    while (flock(lock_fd, LOCK_EX | LOCK_NB) != 0) {
        if (errno == EINTR) {
            if (stop_requested) {
                close(lock_fd);
                close(dir_fd);
                return exit_error;
            }
            continue;
        }
        int err = errno;
        close(lock_fd);
        close(dir_fd);
        return err == EWOULDBLOCK ? exit_busy : exit_error;
    }

    struct stat post_fd_st;
    struct stat post_dir_st;
    if (
        fstat(lock_fd, &post_fd_st) != 0
        || fstatat(dir_fd, lock_name, &post_dir_st, AT_SYMLINK_NOFOLLOW) != 0
        || !S_ISREG(post_fd_st.st_mode)
        || !S_ISREG(post_dir_st.st_mode)
        || post_fd_st.st_nlink != 1
        || post_dir_st.st_nlink != 1
        || post_dir_st.st_dev != pre_st.st_dev
        || post_dir_st.st_ino != pre_st.st_ino
        || post_fd_st.st_uid != geteuid()
        || post_dir_st.st_uid != geteuid()
    ) {
        close(lock_fd);
        close(dir_fd);
        return exit_replaced;
    }
    close(dir_fd);

    if (fchmod(lock_fd, 0600) != 0) {
        close(lock_fd);
        return exit_error;
    }

    if (fputs("LOCKED\n", stdout) == EOF || fflush(stdout) != 0) {
        close(lock_fd);
        return exit_error;
    }

    char buf[64];
    while (!stop_requested) {
        ssize_t n = read(STDIN_FILENO, buf, sizeof(buf));
        if (n == 0) break;
        if (n < 0) {
            if (errno == EINTR) continue;
            break;
        }
    }

    close(lock_fd);
    return exit_ok;
}
