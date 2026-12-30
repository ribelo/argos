#!/usr/bin/env bash
set -eu
for app in foot mousepad featherpad chrome; do
    for topology in seat0 separate shared; do
        dbus-run-session -- python3 scripts/multi-seat.py "$app" "$topology"
    done
done
