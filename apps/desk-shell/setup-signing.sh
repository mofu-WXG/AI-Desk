#!/bin/bash
set -euo pipefail

identity_name="${AI_DESK_CODESIGN_IDENTITY:-AI Desk Local Code Signer}"
check_only=false

usage() {
    cat <<'EOF'
用法：setup-signing.sh [--check] [--identity <name>] [--help]

为 AI Desk.app 在登录钥匙串中创建并信任有效期为 10 年的本机代码签名证书。
  --check            只读检查有效签名身份，找到时输出 SHA-1 和证书名称
  --identity <name>  证书名称，默认使用 AI_DESK_CODESIGN_IDENTITY 或 AI Desk Local Code Signer
  --help             显示帮助
EOF
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --check)
            check_only=true
            shift
            ;;
        --identity)
            if [ "$#" -lt 2 ] || [[ "$2" == --* ]]; then
                printf '%s\n' '请为 --identity 提供证书名称。' >&2
                exit 2
            fi
            identity_name="$2"
            shift 2
            ;;
        --help)
            usage
            exit 0
            ;;
        *)
            usage >&2
            exit 2
            ;;
    esac
done

if [ "$identity_name" = '-' ] && "$check_only"; then
    exit 1
fi
if [[ -z "$identity_name" || "$identity_name" == '-' || "$identity_name" == *[[:cntrl:]]* ]]; then
    printf '%s\n' '请指定有效的代码签名证书名称。' >&2
    exit 2
fi

find_identity() {
    security find-identity -v -p codesigning |
        AI_DESK_SIGNING_LOOKUP_NAME="$identity_name" awk '
            /^[[:space:]]*[0-9]+\)[[:space:]]/ && length($2) == 40 && $2 ~ /^[[:xdigit:]]+$/ {
                name = $0
                sub(/^[[:space:]]*[0-9]+\)[[:space:]]+[[:xdigit:]]+[[:space:]]+/, "", name)
                sub(/[[:space:]]+$/, "", name)
                if (!found && name == "\"" ENVIRON["AI_DESK_SIGNING_LOOKUP_NAME"] "\"") {
                    print $2 " " ENVIRON["AI_DESK_SIGNING_LOOKUP_NAME"]
                    found = 1
                }
            }
            END { if (!found) exit 1 }
        '
}

if identity="$(find_identity)"; then
    printf '%s\n' "$identity"
    exit 0
fi
if "$check_only"; then
    exit 1
fi

set +x
keychain="$HOME/Library/Keychains/login.keychain-db"
umask 077
tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT
chmod 700 "$tmp_dir"
key="$tmp_dir/signer.key"
cert="$tmp_dir/signer.crt"
p12="$tmp_dir/signer.p12"

cat > "$tmp_dir/openssl.cnf" <<'EOF'
[req]
distinguished_name = subject
x509_extensions = code_signing
[subject]
[code_signing]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
EOF

subject_name="${identity_name//\\/\\\\}"
subject_name="${subject_name//\//\\/}"
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -utf8 \
    -config "$tmp_dir/openssl.cnf" -subj "/CN=$subject_name" -keyout "$key" -out "$cert"
pass="$(openssl rand -hex 16)"
printf '%s\n' "$pass" > "$tmp_dir/password"

set --
pkcs12_help="$(openssl pkcs12 -help 2>&1 || true)"
if [[ "$pkcs12_help" == *-legacy* ]]; then
    set -- -legacy
fi
openssl pkcs12 -export "$@" -inkey "$key" -in "$cert" -name "$identity_name" \
    -passout "file:$tmp_dir/password" -out "$p12"
security import "$p12" -k "$keychain" -P "$pass" -T /usr/bin/codesign -T /usr/bin/security
security add-trusted-cert -r trustRoot -p codeSign -k "$keychain" "$cert"

if ! identity="$(find_identity)"; then
    printf '%s\n' '签名证书已导入，但 macOS 未将其列为有效的代码签名身份。' >&2
    exit 1
fi
printf '%s\n' "$identity"
printf '%s\n' '代码签名身份已设置，下次构建时会自动使用。'
