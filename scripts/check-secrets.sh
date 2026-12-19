#!/usr/bin/env bash
set -euo pipefail

# Read the staged patch, not working-tree files. Report locations, never values.
git diff --cached --no-ext-diff --no-textconv --no-color --unified=0 --diff-filter=ACMRT -- |
  LC_ALL=C awk '
    function credential(line,    key, rest, quote, end, value) {
      key = "(api[-_]?key|access[-_]?key([-_]?id)?|password|passwd|(client[-_]?)?secret([-_]?key)?|((access|refresh|auth)[-_]?)?token|private[-_]?key)"
      if (!match(tolower(line), "(^|[^[:alnum:]_])([[:alnum:]_]*_)?" key "[\042\047]?[[:space:]]*[:=][[:space:]]*")) return 0
      rest = substr(line, RSTART + RLENGTH)
      quote = substr(rest, 1, 1)
      if (quote == "\042" || quote == "\047" || quote == "`") {
        end = index(substr(rest, 2), quote)
        if (!end) return 0
        value = substr(rest, 2, end - 1)
      } else {
        # Unquoted literals in env files or shell assignments, not source expressions.
        if (!match(tolower(line), "^[[:space:]]*(export[[:space:]]+)?([[:alnum:]_]*_)?" key "=")) return 0
        if (!match(rest, /^[[:alnum:]_+\/.@=-]+/)) return 0
        value = substr(rest, 1, RLENGTH)
      }
      return value != "" && value !~ /^\$[{[:alpha:]_]/
    }

    /^diff --git / { hunk = 0; file = "staged file" }
    !hunk && /^\+\+\+ / { file = substr($0, 5) }
    /^@@ / {
      match($0, /\+[0-9]+/)
      number = substr($0, RSTART + 1, RLENGTH - 1) + 0
      hunk = 1
      next
    }
    hunk && /^ / { number++ }
    hunk && /^\+/ {
      line = substr($0, 2)
      if (line ~ /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ ||
          line ~ /(^|[^[:alnum:]_])(gh[pousr]_[[:alnum:]]{36,}|github_pat_[[:alnum:]_]{22,}|(AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-[[:alnum:]-]{10,}|sk_(live|test)_[[:alnum:]]{16,}|sk-(proj-|svcacct-)?[[:alnum:]_-]{20,}|AIza[[:alnum:]_-]{35})([^[:alnum:]_]|$)/ ||
          line ~ /[[:alpha:]][[:alnum:]+.-]*:\/\/[^[:space:]\/@:]+:[^[:space:]\/@]+@/ ||
          credential(line)) {
        printf "Possible hardcoded secret in %s:%d\n", file, number > "/dev/stderr"
        found = 1
      }
      number++
    }
    END { if (found) exit 1 }
  '
