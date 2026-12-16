#!/bin/sh
set -eu
cd "$(dirname "$0")"
: "${TEST_DATABASE_ADMIN_URL:?Set TEST_DATABASE_ADMIN_URL to a disposable PostgreSQL 18 cluster on 127.0.0.1}"
scratch="${MOBILE_PROBE_DIR:-$(mktemp -d)}"
mkdir -p "$scratch"
scratch="$(cd "$scratch" && pwd)"

verify() {
  node verify.mjs "$1" "$2" online
  node verify.mjs "$1" "$2" outage
}

case "${1:-both}" in
  both|swift|kotlin) ;;
  *) echo "usage: $0 [both|swift|kotlin]" >&2; exit 1 ;;
esac
if [ "${1:-both}" != kotlin ]; then
  swift build --disable-automatic-resolution --jobs 3 --scratch-path "$scratch/build" \
    --cache-path "$scratch/cache" --config-path "$scratch/config" --security-path "$scratch/security"
  verify swift "$scratch/build/debug/SwiftCollectorProbe"
fi
if [ "${1:-both}" != swift ]; then
  mvn -B -ntp -Dmaven.repo.local="$scratch/m2" org.apache.maven.plugins:maven-dependency-plugin:3.8.1:build-classpath \
    -Dmdep.outputFile="$scratch/kotlin-cp"
  verify kotlin "$scratch/kotlin-cp"
fi
