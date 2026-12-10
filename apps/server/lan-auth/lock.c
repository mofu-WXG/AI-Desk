#define _POSIX_C_SOURCE 200809L
#define _DARWIN_C_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pwd.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

enum {
    exit_error = 1,
    exit_busy = 2,
    max_hex_chars = 4096,
    max_line_chars = max_hex_chars + 64,
};

static const char *const lock_subdir = ".ai-desk";
static const char *const lock_filename = "com.ai-desk.lan-auth.admin.lock";
static const char *const keychain_service = "com.ai-desk.lan-auth";
static const char *const keychain_account = "admin";
static const char *const security_bin = "/usr/bin/security";

static volatile sig_atomic_t stop_requested = 0;

static void handle_stop_signal(int signo) {
    (void)signo;
    stop_requested = 1;
}

static uint64_t monotonic_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (uint64_t)ts.tv_sec * 1000u + (uint64_t)(ts.tv_nsec / 1000000L);
}

/* Walk every path component with O_NOFOLLOW from / so symlinks cannot redirect the lock file. */
static int open_owned_dir(const char *path) {
    if (path == NULL || path[0] != '/') return -1;
    char *segments = strdup(path + 1);
    if (segments == NULL) return -1;
    const int flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
    int fd = open("/", flags);
    char *cursor = segments;
    while (fd >= 0) {
        if (*cursor == '\0') break;
        char *slash = strchr(cursor, '/');
        if (slash != NULL) *slash = '\0';
        if (*cursor == '\0' || strcmp(cursor, ".") == 0 || strcmp(cursor, "..") == 0) {
            close(fd);
            fd = -1;
            break;
        }
        int child = openat(fd, cursor, flags);
        close(fd);
        fd = child;
        cursor = slash == NULL ? cursor + strlen(cursor) : slash + 1;
    }
    free(segments);
    if (fd < 0) return -1;
    struct stat info;
    if (fstat(fd, &info) != 0 || !S_ISDIR(info.st_mode) || info.st_uid != geteuid()) {
        close(fd);
        return -1;
    }
    return fd;
}

/* Resolve the system account home directory via getpwuid(geteuid()) — completely immune to $HOME. */
static int open_system_lock_dir(void) {
    uid_t uid = geteuid();
    struct passwd *pw = getpwuid(uid);
    if (pw == NULL || pw->pw_dir == NULL || pw->pw_dir[0] != '/') return -1;

    int home_fd = open_owned_dir(pw->pw_dir);
    if (home_fd < 0) return -1;

    if (mkdirat(home_fd, lock_subdir, 0700) != 0 && errno != EEXIST) {
        close(home_fd);
        return -1;
    }

    int dir_fd = openat(home_fd, lock_subdir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    close(home_fd);
    if (dir_fd < 0) return -1;

    struct stat info;
    if (fstat(dir_fd, &info) != 0 || !S_ISDIR(info.st_mode) || info.st_uid != uid) {
        close(dir_fd);
        return -1;
    }
    return dir_fd;
}

static bool write_all(int fd, const char *buf, size_t len) {
    size_t offset = 0;
    while (offset < len) {
        ssize_t n = write(fd, buf + offset, len - offset);
        if (n < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        offset += (size_t)n;
    }
    return true;
}

static bool is_valid_seq(const char *s, size_t len) {
    if (len == 0 || len > 16) return false;
    for (size_t i = 0; i < len; i++) {
        if (s[i] < '0' || s[i] > '9') return false;
    }
    return true;
}

static bool is_valid_hex(const char *s, size_t len) {
    if (len == 0 || len > max_hex_chars || (len % 2) != 0) return false;
    for (size_t i = 0; i < len; i++) {
        char c = s[i];
        bool ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
        if (!ok) return false;
    }
    return true;
}

/*
 * Spawns /usr/bin/security -i while deliberately inheriting lock_fd (FD_CLOEXEC == 0).
 * Because BSD flock(2) locks are bound to the open file description and inherited across
 * fork/exec, the kernel keeps LOCK_EX held until BOTH this supervisor and /usr/bin/security exit
 * — even if the parent Node process or this supervisor receives SIGKILL mid-write.
 */
static bool write_keychain_hex(const char *hex, size_t hex_len) {
    int in_pipe[2];
    if (pipe(in_pipe) != 0) return false;
    if (fcntl(in_pipe[1], F_SETFD, FD_CLOEXEC) != 0) {
        close(in_pipe[0]);
        close(in_pipe[1]);
        return false;
    }

    pid_t pid = fork();
    if (pid < 0) {
        close(in_pipe[0]);
        close(in_pipe[1]);
        return false;
    }
    if (pid == 0) {
        if (dup2(in_pipe[0], STDIN_FILENO) < 0) _exit(126);
        close(in_pipe[0]);
        close(in_pipe[1]);
        int devnull = open("/dev/null", O_WRONLY);
        if (devnull >= 0) {
            (void)dup2(devnull, STDOUT_FILENO);
            (void)dup2(devnull, STDERR_FILENO);
            if (devnull > STDERR_FILENO) close(devnull);
        }
        char *argv[] = { (char *)security_bin, (char *)"-i", NULL };
        execve(security_bin, argv, environ);
        _exit(127);
    }

    close(in_pipe[0]);
    char cmd[max_hex_chars + 160];
    int cmd_len = snprintf(
        cmd,
        sizeof(cmd),
        "add-generic-password -U -s %s -a %s -X %.*s\n",
        keychain_service,
        keychain_account,
        (int)hex_len,
        hex
    );
    bool wrote = cmd_len > 0 && (size_t)cmd_len < sizeof(cmd) && write_all(in_pipe[1], cmd, (size_t)cmd_len);
    memset(cmd, 0, sizeof(cmd));
    close(in_pipe[1]);

    int status = 0;
    while (waitpid(pid, &status, 0) < 0) {
        if (errno == EINTR) continue;
        return false;
    }
    return wrote && WIFEXITED(status) && WEXITSTATUS(status) == 0;
}

static bool parse_timeout(const char *raw, long *out) {
    char *end = NULL;
    errno = 0;
    long parsed = strtol(raw, &end, 10);
    if (errno != 0 || end == raw || *end != '\0' || parsed < 0 || parsed > 15000) {
        return false;
    }
    *out = parsed;
    return true;
}

int main(int argc, char **argv) {
    if (argc < 2 || argc > 4) return exit_error;

    long timeout_ms = 2000;
    bool use_system_home = false;
    const char *explicit_dir = NULL;

    if (strcmp(argv[1], "--system") == 0) {
        use_system_home = true;
        if (argc == 3) {
            if (!parse_timeout(argv[2], &timeout_ms)) return exit_error;
        } else if (argc != 2) {
            return exit_error;
        }
    } else if (strcmp(argv[1], "--dir") == 0) {
        if (argc < 3 || argc > 4) return exit_error;
        explicit_dir = argv[2];
        if (argc == 4 && !parse_timeout(argv[3], &timeout_ms)) return exit_error;
    } else {
        return exit_error;
    }

    signal(SIGPIPE, SIG_IGN);
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = handle_stop_signal;
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);

    int dir_fd = use_system_home ? open_system_lock_dir() : open_owned_dir(explicit_dir);
    if (dir_fd < 0) return exit_error;

    int lock_fd = openat(dir_fd, lock_filename, O_CREAT | O_RDWR | O_NOFOLLOW, 0600);
    close(dir_fd);
    if (lock_fd < 0) return exit_error;

    struct stat info;
    if (fstat(lock_fd, &info) != 0 || !S_ISREG(info.st_mode) || info.st_uid != geteuid()) {
        close(lock_fd);
        return exit_error;
    }
    if (fchmod(lock_fd, 0600) != 0) {
        close(lock_fd);
        return exit_error;
    }
    /* Keep lock_fd inheritable across execve(/usr/bin/security) so flock stays held until security exits. */
    if (fcntl(lock_fd, F_SETFD, 0) != 0) {
        close(lock_fd);
        return exit_error;
    }

    uint64_t deadline = monotonic_ms() + (uint64_t)timeout_ms;
    while (true) {
        if (flock(lock_fd, LOCK_EX | LOCK_NB) == 0) break;
        if (errno == EINTR) {
            if (stop_requested) {
                close(lock_fd);
                return exit_error;
            }
            continue;
        }
        if (errno == EWOULDBLOCK) {
            if (stop_requested || monotonic_ms() >= deadline) {
                close(lock_fd);
                return exit_busy;
            }
            struct timespec pause_ts = { .tv_sec = 0, .tv_nsec = 25 * 1000 * 1000 };
            nanosleep(&pause_ts, NULL);
            continue;
        }
        close(lock_fd);
        return exit_error;
    }

    if (fputs("LOCKED\n", stdout) == EOF || fflush(stdout) != 0) {
        close(lock_fd);
        return exit_error;
    }

    char line[max_line_chars];
    while (!stop_requested && fgets(line, sizeof(line), stdin) != NULL) {
        size_t len = strlen(line);
        if (len == 0 || line[len - 1] != '\n') {
            int ch;
            while ((ch = fgetc(stdin)) != '\n' && ch != EOF) {}
            fputs("ERR 0\n", stdout);
            fflush(stdout);
            continue;
        }
        line[len - 1] = '\0';
        len -= 1;
        if (len > 8 && strncmp(line, "WRITE ", 6) == 0) {
            char *seq_start = line + 6;
            char *space = strchr(seq_start, ' ');
            if (space != NULL) {
                size_t seq_len = (size_t)(space - seq_start);
                char *hex_start = space + 1;
                size_t hex_len = strlen(hex_start);
                if (is_valid_seq(seq_start, seq_len) && is_valid_hex(hex_start, hex_len)) {
                    char seq_copy[20];
                    memcpy(seq_copy, seq_start, seq_len);
                    seq_copy[seq_len] = '\0';
                    bool ok = write_keychain_hex(hex_start, hex_len);
                    memset(line, 0, sizeof(line));
                    fprintf(stdout, "%s %s\n", ok ? "OK" : "ERR", seq_copy);
                    fflush(stdout);
                    continue;
                }
            }
        }
        memset(line, 0, sizeof(line));
        fputs("ERR 0\n", stdout);
        fflush(stdout);
    }

    close(lock_fd);
    return 0;
}
