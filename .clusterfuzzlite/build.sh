#!/bin/sh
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

set -eu

FUZZ_DIR="fuzz"

if [ ! -d "$FUZZ_DIR" ]; then
  echo "ERROR: Fuzz directory '$FUZZ_DIR' does not exist." >&2
  exit 1
fi

npm ci --ignore-scripts
npm run build

# Verify every target using the zero-dependency Node.js ClusterFuzzLite runner
node fuzz/run-cflite.js --max-seconds=1 --max-runs=100
