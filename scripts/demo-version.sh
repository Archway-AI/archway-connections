#!/usr/bin/env bash
set -eu

case "$1" in
  node)
    [[ $2 =~ ^v([0-9]+)\.([0-9]+)\.[0-9]+$ ]] || exit 1
    [[ ${BASH_REMATCH[1]} == 26 || ( ${BASH_REMATCH[1]} == 24 && ${BASH_REMATCH[2]} -ge 11 ) ]]
    ;;
  pnpm) [[ $2 =~ ^11\.[0-9]+\.[0-9]+$ ]] ;;
  *) exit 2 ;;
esac
