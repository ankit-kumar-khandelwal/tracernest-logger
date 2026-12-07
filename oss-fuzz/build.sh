#!/bin/bash -eu
# Copyright 2026 TracerNest-Logger Contributors
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#      http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

# Install devDependencies without modifying package.json's zero runtime dependencies
npm ci --ignore-scripts

# Build TypeScript sources to dist/
npm run build

# Install Jazzer.js ephemerally for OSS-Fuzz libFuzzer instrumentation
npm install --no-save @jazzer.js/core

PROJECT_NAME="${PROJECT_NAME:-tracernest-logger}"

for target in fuzz/fuzz_*.js; do
  name="$(basename "$target" .js)"
  compile_javascript_fuzzer "$PROJECT_NAME" "$target" --sync

  seed_dir="fuzz/corpus/$name"
  if [ -d "$seed_dir" ] && command -v zip >/dev/null 2>&1; then
    zip -j "$OUT/${name}_seed_corpus.zip" "$seed_dir"/*
  fi
done
