#!/usr/bin/env bash
set -euo pipefail

# Read filenames from STDIN (pre-commit passes them here)
while IFS= read -r file; do
  if [[ -f "$file" ]]; then
    if grep -RInE "(api[-_]?key|secret|aws[-_]?secret|aws_secret_access_key|aws_access_key_id|private[-_ ]?key|password|token|BEGIN RSA PRIVATE KEY|BEGIN DSA PRIVATE KEY|BEGIN EC PRIVATE KEY|SSH PRIVATE KEY)" "$file" >/dev/null 2>&1; then
      echo "Secret-like pattern detected in $file" >&2
      grep -EnI "(api[-_]?key|secret|aws[-_]?secret|aws_secret_access_key|aws_access_key_id|private[-_ ]?key|password|token|BEGIN RSA PRIVATE KEY|BEGIN DSA PRIVATE KEY|BEGIN EC PRIVATE KEY|SSH PRIVATE KEY)" "$file" | head -n 5
      exit 1
    fi
  fi
done < /dev/stdin
exit 0
