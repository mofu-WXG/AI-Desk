#define _DARWIN_C_SOURCE
#define NAPI_VERSION 6

#include <errno.h>
#include <fcntl.h>
#include <node_api.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

static napi_value throw_coded_error(napi_env env, const char *code) {
    napi_throw_error(env, code, code);
    return NULL;
}

static bool read_utf8_arg(napi_env env, napi_value val, char **out_buf, size_t *out_len) {
    napi_valuetype type;
    if (napi_typeof(env, val, &type) != napi_ok || type != napi_string) return false;
    size_t len = 0;
    if (napi_get_value_string_utf8(env, val, NULL, 0, &len) != napi_ok) return false;
    if (len == 0 || len > 4096) return false;
    char *buf = (char *)malloc(len + 1);
    if (buf == NULL) return false;
    size_t copied = 0;
    if (napi_get_value_string_utf8(env, val, buf, len + 1, &copied) != napi_ok) {
        free(buf);
        return false;
    }
    buf[copied] = '\0';
    /* Reject embedded NUL bytes. */
    if (strlen(buf) != copied) {
        free(buf);
        return false;
    }
    *out_buf = buf;
    *out_len = copied;
    return true;
}

static bool is_valid_filename(const char *name) {
    if (name == NULL || name[0] == '\0') return false;
    if (strcmp(name, ".") == 0 || strcmp(name, "..") == 0) return false;
    if (strchr(name, '/') != NULL) return false;
    return true;
}

static int open_dir_nofollow(const char *abs_dir, const char **out_err_code) {
    *out_err_code = "store_lock_unavailable";
    if (abs_dir == NULL || abs_dir[0] != '/') {
        *out_err_code = "store_lock_invalid_path";
        return -1;
    }
    int dir_fd = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (dir_fd < 0) return -1;

    uid_t uid = geteuid();
    const char *cursor = abs_dir + 1;
    while (*cursor != '\0') {
        while (*cursor == '/') cursor++;
        if (*cursor == '\0') break;
        const char *slash = strchr(cursor, '/');
        size_t len = slash == NULL ? strlen(cursor) : (size_t)(slash - cursor);
        if (len == 0 || len >= 256) {
            close(dir_fd);
            *out_err_code = "store_lock_invalid_path";
            return -1;
        }
        char component[256];
        memcpy(component, cursor, len);
        component[len] = '\0';
        if (strcmp(component, ".") == 0 || strcmp(component, "..") == 0) {
            close(dir_fd);
            *out_err_code = "store_lock_invalid_path";
            return -1;
        }
        int next_fd = openat(dir_fd, component, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        close(dir_fd);
        if (next_fd < 0) {
            if (errno == ELOOP) *out_err_code = "store_lock_invalid_file";
            return -1;
        }
        dir_fd = next_fd;
        cursor += len;

        /* Skip any trailing slashes to determine if this is the final lock directory. */
        const char *rest = cursor;
        while (*rest == '/') rest++;
        bool is_final = (*rest == '\0');

        struct stat st;
        if (fstat(dir_fd, &st) != 0 || !S_ISDIR(st.st_mode)) {
            close(dir_fd);
            return -1;
        }
        if (is_final) {
            /* Final lock directory must be owned by the current user and not group/world-writable
               so no other local user can unlink or replace the lock filename while held. */
            if (st.st_uid != uid || (st.st_mode & (S_IWGRP | S_IWOTH)) != 0) {
                close(dir_fd);
                *out_err_code = "store_lock_unsafe_dir";
                return -1;
            }
        } else {
            /* Ancestors must be owned by root or current user, and either non-group/world-writable
               or sticky (e.g. /private/tmp) so other users cannot rename/replace our subdirectories. */
            bool trusted_owner = (st.st_uid == 0 || st.st_uid == uid);
            bool safe_write_bits = ((st.st_mode & (S_IWGRP | S_IWOTH)) == 0) || ((st.st_mode & S_ISVTX) != 0);
            if (!trusted_owner || !safe_write_bits) {
                close(dir_fd);
                *out_err_code = "store_lock_unsafe_dir";
                return -1;
            }
        }
    }

    struct stat info;
    if (fstat(dir_fd, &info) != 0 || !S_ISDIR(info.st_mode)) {
        close(dir_fd);
        return -1;
    }
    if (info.st_uid != uid || (info.st_mode & (S_IWGRP | S_IWOTH)) != 0) {
        close(dir_fd);
        *out_err_code = "store_lock_unsafe_dir";
        return -1;
    }
    return dir_fd;
}

static napi_value js_acquire(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2];
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc != 2) {
        return throw_coded_error(env, "store_lock_invalid_path");
    }

    char *abs_dir = NULL;
    char *lock_name = NULL;
    size_t abs_dir_len = 0;
    size_t lock_name_len = 0;
    if (!read_utf8_arg(env, argv[0], &abs_dir, &abs_dir_len)) {
        return throw_coded_error(env, "store_lock_invalid_path");
    }
    if (!read_utf8_arg(env, argv[1], &lock_name, &lock_name_len)) {
        free(abs_dir);
        return throw_coded_error(env, "store_lock_invalid_path");
    }
    (void)abs_dir_len;
    (void)lock_name_len;

    if (!is_valid_filename(lock_name)) {
        free(abs_dir);
        free(lock_name);
        return throw_coded_error(env, "store_lock_invalid_path");
    }

    const char *dir_err_code = "store_lock_unavailable";
    int dir_fd = open_dir_nofollow(abs_dir, &dir_err_code);
    free(abs_dir);
    if (dir_fd < 0) {
        free(lock_name);
        return throw_coded_error(env, dir_err_code);
    }

    int lock_fd = openat(dir_fd, lock_name, O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (lock_fd < 0) {
        int err = errno;
        close(dir_fd);
        free(lock_name);
        return throw_coded_error(env, err == ELOOP ? "store_lock_invalid_file" : "store_lock_unavailable");
    }

    struct stat pre_st;
    if (fstat(lock_fd, &pre_st) != 0) {
        close(lock_fd);
        close(dir_fd);
        free(lock_name);
        return throw_coded_error(env, "store_lock_unavailable");
    }
    if (!S_ISREG(pre_st.st_mode)) {
        close(lock_fd);
        close(dir_fd);
        free(lock_name);
        return throw_coded_error(env, "store_lock_invalid_file");
    }
    if (pre_st.st_nlink != 1) {
        close(lock_fd);
        close(dir_fd);
        free(lock_name);
        return throw_coded_error(env, "store_lock_hardlink_rejected");
    }
    if (pre_st.st_uid != geteuid()) {
        close(lock_fd);
        close(dir_fd);
        free(lock_name);
        return throw_coded_error(env, "store_lock_owner_mismatch");
    }

    while (flock(lock_fd, LOCK_EX | LOCK_NB) != 0) {
        if (errno == EINTR) continue;
        int err = errno;
        close(lock_fd);
        close(dir_fd);
        free(lock_name);
        return throw_coded_error(env, err == EWOULDBLOCK ? "store_process_lock_busy" : "store_lock_unavailable");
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
        free(lock_name);
        return throw_coded_error(env, "store_lock_replaced");
    }
    close(dir_fd);
    free(lock_name);

    if (fchmod(lock_fd, 0600) != 0) {
        close(lock_fd);
        return throw_coded_error(env, "store_lock_unavailable");
    }

    napi_value result = NULL;
    if (napi_create_int32(env, lock_fd, &result) != napi_ok) {
        close(lock_fd);
        return NULL;
    }
    return result;
}

static napi_value js_release(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1];
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc == 1) {
        int32_t fd = -1;
        if (napi_get_value_int32(env, argv[0], &fd) == napi_ok && fd >= 0) {
            close(fd);
        }
    }
    napi_value undef = NULL;
    napi_get_undefined(env, &undef);
    return undef;
}

static napi_value init_module(napi_env env, napi_value exports) {
    napi_value acquire_fn = NULL;
    napi_value release_fn = NULL;
    if (napi_create_function(env, "acquire", NAPI_AUTO_LENGTH, js_acquire, NULL, &acquire_fn) != napi_ok) return NULL;
    if (napi_create_function(env, "release", NAPI_AUTO_LENGTH, js_release, NULL, &release_fn) != napi_ok) return NULL;
    if (napi_set_named_property(env, exports, "acquire", acquire_fn) != napi_ok) return NULL;
    if (napi_set_named_property(env, exports, "release", release_fn) != napi_ok) return NULL;
    return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init_module)
