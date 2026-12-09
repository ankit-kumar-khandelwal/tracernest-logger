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

FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694

WORKDIR /workspace/tracernest-logger
COPY package*.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY . .
RUN sh .clusterfuzzlite/build.sh

CMD ["node", "fuzz/run-cflite.js", "--max-seconds=30"]
