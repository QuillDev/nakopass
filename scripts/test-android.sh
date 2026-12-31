#!/usr/bin/env bash
# Checks which apps may be offered a saved login. Needs kotlinc and Java, not the Android SDK.
set -euo pipefail
cd "$(dirname "$0")/../clients/android"
lib=$(dirname "$(readlink -f "$(command -v kotlinc)")")/../lib
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
kotlinc -cp "$lib/kotlin-test.jar" -d "$work/test.jar" FillTarget.kt test/FillTargetTest.kt
java -cp "$work/test.jar:$lib/kotlin-stdlib.jar:$lib/kotlin-test.jar" bot.nako.pass.FillTargetTestKt
