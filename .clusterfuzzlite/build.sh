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

set -o pipefail

cd "$SRC/tracernest-logger"

PROJECT_NAME="${PROJECT_NAME:-tracernest-logger}"
FUZZ_DIR="fuzz"

echo "ClusterFuzzLite build for $PROJECT_NAME"
echo "Node.js version: $(node --version)"
echo "npm version: $(npm --version)"

if [ ! -d "$FUZZ_DIR" ]; then
  echo "ERROR: Fuzz directory '$FUZZ_DIR' does not exist."
  exit 1
fi

mapfile -d '' -t targets < <(find "$FUZZ_DIR" -maxdepth 1 -type f -name 'fuzz_*.js' -print0)
if [ "${#targets[@]}" -eq 0 ]; then
  echo "ERROR: No JavaScript fuzz targets found in '$FUZZ_DIR'."
  exit 1
fi

# Install locked build dependencies and compile TypeScript sources
npm ci --ignore-scripts
npm run build

# Install locked Jazzer.js dependencies from fuzz/package-lock.json without altering root package.json
npm --prefix "$FUZZ_DIR" ci --ignore-scripts
mkdir -p node_modules
cp -rn "$FUZZ_DIR/node_modules/." node_modules/

shopt -s nullglob

for target in "${targets[@]}"; do
  name="$(basename "$target" .js)"
  echo "Compiling ClusterFuzzLite target: $name"
  compile_javascript_fuzzer "$PROJECT_NAME" "$target" --sync

  seed_dir="$FUZZ_DIR/corpus/$name"
  if [ -d "$seed_dir" ]; then
    seeds=("$seed_dir"/*)
    if [ "${#seeds[@]}" -gt 0 ] && command -v zip >/dev/null 2>&1; then
      zip -j "$OUT/${name}_seed_corpus.zip" "${seeds[@]}"
    fi
  fi
done

echo "ClusterFuzzLite build completed."
ls -lah "$OUT"
