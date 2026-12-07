#!/bin/bash
# Test the wrapper without starting Cypress or posting to Matrix.
set -eu
repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
mkdir "$tmp/bin"

printf '%s\n' '#!/bin/bash' \
  'printf "%s\n" "$PWD" "$@" > "$TEST_NPM_CALL"' \
  'exit "${TEST_NPM_STATUS:-0}"' > "$tmp/bin/npm"
printf '%s\n' '#!/bin/bash' \
  'printf "%s\n" "$@" > "$TEST_CURL_CALL"' > "$tmp/bin/curl"
chmod +x "$tmp/bin/npm" "$tmp/bin/curl"
export PATH="$tmp/bin:$PATH" TEST_NPM_CALL="$tmp/npm-call" TEST_CURL_CALL="$tmp/curl-call"

check_invocation() {
  local caller=$1 script=$2
  rm -f -- "$TEST_NPM_CALL" "$TEST_CURL_CALL"
  (cd -- "$caller" && "$script" dummy-token 123) > "$tmp/output" 2>&1
  local -a actual
  mapfile -t actual < "$TEST_NPM_CALL"
  [[ ${#actual[@]} == 6 && ${actual[0]} == "$repo_root" && ${actual[1]} == run && ${actual[2]} == cy:run && ${actual[3]} == -- && ${actual[4]} == --spec && ${actual[5]} == cypress/integration/sasjs.tests.ts,cypress/integration/session-initialization.tests.ts ]] || {
    printf 'Incorrect npm cwd/arguments from %s:\n' "$caller" >&2
    printf '  %s\n' "${actual[@]}" >&2
    return 1
  }
  [[ -f "$repo_root/cypress/integration/sasjs.tests.ts" && -f "$repo_root/cypress/integration/session-initialization.tests.ts" ]]
  [[ ! -e "$TEST_CURL_CALL" ]]
  printf 'PASS invocation from %s\n' "$caller"
}

check_invocation "$repo_root" ./sasjs-tests/sasjs-cypress-run.sh
check_invocation "$repo_root/sasjs-tests" ./sasjs-cypress-run.sh
check_invocation "$tmp" "$repo_root/sasjs-tests/sasjs-cypress-run.sh"

rm -f -- "$TEST_CURL_CALL"
if (cd -- "$repo_root/sasjs-tests" && TEST_NPM_STATUS=7 ./sasjs-cypress-run.sh dummy-token 123) > "$tmp/output" 2>&1; then
  printf 'Expected wrapper to fail when Cypress fails\n' >&2
  exit 1
fi
[[ -f "$TEST_CURL_CALL" ]] || { printf 'Expected stubbed Matrix notification\n' >&2; exit 1; }
printf 'PASS failure propagates and calls stubbed curl only\n'
