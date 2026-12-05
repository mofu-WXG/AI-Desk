#define _POSIX_C_SOURCE 200809L
#define _DARWIN_C_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#ifdef __APPLE__
#include <sys/acl.h>
#endif

enum { unavailable = 1, conflict = 2, write_failed = 3 };
enum { max_content = 240 + 16384 + 5, id_length = 32, max_records = 128 };

struct directories {
    int target;
    int stage;
    char identities[160];
};

static bool same(const struct stat *a, const struct stat *b) {
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino;
}

static bool private_fd(int fd, const struct stat *info, mode_t mode) {
    if (info->st_uid != geteuid() || (info->st_mode & 07777) != mode) return false;
#ifdef __APPLE__
    acl_t acl = acl_get_fd_np(fd, ACL_TYPE_EXTENDED);
    if (acl == NULL) return errno == ENOENT;
    acl_entry_t entry;
    // Darwin returns 0 for an existing entry and EINVAL for a missing first entry in a valid ACL.
    bool empty = acl_valid(acl) == 0 && acl_get_entry(acl, ACL_FIRST_ENTRY, &entry) == -1 && errno == EINVAL;
    acl_free(acl);
    return empty;
#else
    (void)fd;
    return true;
#endif
}

/* Open each component relative to a pinned parent, rejecting all symlinks. */
static int open_tree(const char *path, struct stat *info, const struct stat *ancestor, bool *contains) {
    if (path[0] != '/') return -1;
    char *segments = strdup(path + 1);
    if (segments == NULL) return -1;
    const int flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW;
    int fd = open("/", flags);
    char *cursor = segments;
    while (fd >= 0) {
        if (fstat(fd, info) != 0) break;
        if (ancestor != NULL && same(info, ancestor)) *contains = true;
        if (*cursor == '\0') {
            free(segments);
            return fd;
        }
        char *slash = strchr(cursor, '/');
        if (slash != NULL) *slash = '\0';
        if (*cursor == '\0' || strcmp(cursor, ".") == 0 || strcmp(cursor, "..") == 0) break;
        int child = openat(fd, cursor, flags);
        close(fd);
        fd = child;
        cursor = slash == NULL ? cursor + strlen(cursor) : slash + 1;
    }
    if (fd >= 0) close(fd);
    free(segments);
    return -1;
}

static void close_directories(struct directories dirs) {
    if (dirs.target >= 0) close(dirs.target);
    if (dirs.stage >= 0) close(dirs.stage);
}

static struct directories open_directories(const char *vault_path, const char *target_path, const char *stage_path) {
    struct directories dirs = { .target = -1, .stage = -1 };
    struct stat vault, target, stage;
    int vault_fd = open_tree(vault_path, &vault, NULL, NULL);
    if (vault_fd < 0) return dirs;
    close(vault_fd);

    bool stage_in_vault = false;
    dirs.stage = open_tree(stage_path, &stage, &vault, &stage_in_vault);
    if (dirs.stage < 0) return dirs;
    if (stage_in_vault || !private_fd(dirs.stage, &stage, 0700)) return dirs;

    bool target_in_vault = false;
    dirs.target = open_tree(target_path, &target, &vault, &target_in_vault);
    if (dirs.target < 0) return dirs;
    if (target_in_vault && target.st_dev == stage.st_dev && vault.st_dev == stage.st_dev) {
        snprintf(dirs.identities, sizeof(dirs.identities), "%ju:%ju %ju:%ju %ju:%ju",
                 (uintmax_t)vault.st_dev, (uintmax_t)vault.st_ino,
                 (uintmax_t)target.st_dev, (uintmax_t)target.st_ino,
                 (uintmax_t)stage.st_dev, (uintmax_t)stage.st_ino);
    }
    return dirs;
}

static bool directories_match(char **args) {
    struct directories current = open_directories(args[2], args[3], args[4]);
    bool matches = strcmp(current.identities, args[5]) == 0;
    close_directories(current);
    return matches;
}

static bool valid_id(const char *id) {
    return strlen(id) == id_length && strspn(id, "0123456789abcdef") == id_length;
}

static bool same_bytes(int fd, const char *content, size_t length, const struct stat *info) {
    if (info->st_size != (off_t)length) return false;
    char buffer[4096];
    size_t offset = 0;
    while (offset < length) {
        size_t remaining = length - offset;
        ssize_t count = pread(fd, buffer, remaining < sizeof(buffer) ? remaining : sizeof(buffer), (off_t)offset);
        if (count <= 0 || memcmp(content + offset, buffer, (size_t)count) != 0) return false;
        offset += (size_t)count;
    }
    return true;
}

static int stage_content(int stage, const char *name, const char *content, size_t length) {
    const int flags = O_RDWR | O_NOFOLLOW | O_NONBLOCK;
    int fd = openat(stage, name, flags | O_CREAT | O_EXCL, 0600);
    if (fd < 0 && errno == EEXIST) {
        fd = openat(stage, name, flags);
        if (fd < 0) return -1;
        struct stat previous;
        if (fstat(fd, &previous) != 0 || !S_ISREG(previous.st_mode) || !private_fd(fd, &previous, 0600)) {
            close(fd);
            return -1;
        }
        if (same_bytes(fd, content, length, &previous)) return fd;
        // A crash during the initial write may leave an incomplete private file.
        if (previous.st_nlink != 1 || ftruncate(fd, 0) != 0) {
            close(fd);
            return -1;
        }
    }
    if (fd < 0) return -1;
    struct stat info;
    if (fchmod(fd, 0600) != 0 || fstat(fd, &info) != 0 || !private_fd(fd, &info, 0600)) {
        close(fd);
        return -1;
    }
    size_t offset = 0;
    while (offset < length) {
        ssize_t count = write(fd, content + offset, length - offset);
        if (count <= 0) {
            close(fd);
            return -1;
        }
        offset += (size_t)count;
    }
    return fd;
}

static int publish(struct directories dirs, char **args, const char *staged_name, const char *filename) {
    char content[max_content + 1];
    size_t length = fread(content, 1, sizeof(content), stdin);
    if (ferror(stdin) || length == 0 || length > max_content) return write_failed;

    int fd = stage_content(dirs.stage, staged_name, content, length);
    if (fd < 0) return write_failed;
    int result = write_failed;
    struct stat staged;
    if (fstat(fd, &staged) != 0 || fsync(fd) != 0 || fsync(dirs.stage) != 0) goto done;
    if (!directories_match(args)) {
        result = unavailable;
        goto done;
    }

    // The only write to the vault is a same-volume, no-replace link from private staging.
    if (staged.st_nlink != 1 || linkat(dirs.stage, staged_name, dirs.target, filename, 0) != 0) {
        if (staged.st_nlink == 1 && errno != EEXIST) goto done;
        struct stat existing;
        if (fstatat(dirs.target, filename, &existing, AT_SYMLINK_NOFOLLOW) != 0
            || !S_ISREG(existing.st_mode) || !same(&existing, &staged) || existing.st_nlink != 2) {
            result = conflict;
            goto done;
        }
    }
    if (fsync(dirs.target) != 0) goto done;
    result = directories_match(args) ? 0 : unavailable;
done:
    close(fd);
    return result;
}

static int prepare_journal(int stage) {
    int fd = openat(stage, "memos.sqlite", O_RDWR | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0600);
    if (fd < 0) return unavailable;
    struct stat info;
    bool valid = fstat(fd, &info) == 0 && S_ISREG(info.st_mode) && info.st_nlink == 1
        && private_fd(fd, &info, 0600) && fsync(stage) == 0;
    close(fd);
    if (!valid) return unavailable;
    printf("%ju:%ju\n", (uintmax_t)info.st_dev, (uintmax_t)info.st_ino);
    return 0;
}

static int clean(const char *path, const char *expected_identity, int count, char **ids) {
    if (count < 1 || count > max_records) return unavailable;
    for (int i = 0; i < count; i++) if (!valid_id(ids[i])) return unavailable;

    struct stat stage;
    int fd = open_tree(path, &stage, NULL, NULL);
    if (fd < 0) return unavailable;
    char identity[64];
    snprintf(identity, sizeof(identity), "%ju:%ju", (uintmax_t)stage.st_dev, (uintmax_t)stage.st_ino);
    if (strcmp(identity, expected_identity) != 0 || !private_fd(fd, &stage, 0700)) {
        close(fd);
        return unavailable;
    }

    bool removed[max_records];
    for (int i = 0; i < count; i++) {
        char name[id_length + 5];
        snprintf(name, sizeof(name), "%s.tmp", ids[i]);
        removed[i] = unlinkat(fd, name, 0) == 0 || errno == ENOENT;
    }
    int synced = fsync(fd);
    close(fd);
    if (synced != 0) return write_failed;
    for (int i = 0; i < count; i++) if (removed[i]) puts(ids[i]);
    return 0;
}

int main(int argc, char **argv) {
    if (argc < 5) return unavailable;
    if (strcmp(argv[1], "clean") == 0) return clean(argv[2], argv[3], argc - 4, argv + 4);
    struct directories dirs = open_directories(argv[2], argv[3], argv[4]);
    int result = unavailable;
    if (dirs.identities[0] != '\0') {
        if (argc == 5 && strcmp(argv[1], "probe") == 0) {
            puts(dirs.identities);
            result = 0;
        } else if (argc == 6 && strcmp(argv[1], "journal") == 0 && strcmp(dirs.identities, argv[5]) == 0) {
            result = prepare_journal(dirs.stage);
        } else if (argc == 7 && strcmp(argv[1], "publish") == 0 && strcmp(dirs.identities, argv[5]) == 0
                   && valid_id(argv[6])) {
            char staged_name[id_length + 5], filename[id_length + 4];
            snprintf(staged_name, sizeof(staged_name), "%s.tmp", argv[6]);
            snprintf(filename, sizeof(filename), "%s.md", argv[6]);
            result = publish(dirs, argv, staged_name, filename);
        }
    }
    close_directories(dirs);
    return result;
}
