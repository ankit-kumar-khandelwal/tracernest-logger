#!/usr/bin/env node

/**
 * TracerNest Release Packaging Script
 *
 * Automates creating clean distribution packages for SourceForge, GitHub Releases,
 * and offline deployments:
 *  1. tracernest-logger-<version>.tgz       (NPM tarball for offline npm install)
 *  2. tracernest-logger-v<version>.zip      (Complete release bundle for Windows/macOS)
 *  3. tracernest-logger-v<version>.tar.gz   (Complete release bundle for Linux/Unix)
 *  4. tracernest-laravel-bridge-v<version>.zip    (Standalone Laravel 13/12/11 PHP bridge)
 *  5. tracernest-laravel-bridge-v<version>.tar.gz (Standalone Laravel bridge tarball)
 *  6. README.txt                            (SourceForge release instructions & guide)
 *  7. SHA256SUMS.txt                        (Cryptographic verification checksums)
 *
 * Zero external dependencies: Uses native Node.js core modules and standard system tar.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');

const rootDir = path.resolve(__dirname, '..');
const packageJsonPath = path.join(rootDir, 'package.json');
const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
const version = pkg.version;
const packageName = pkg.name;

console.log(`\n================================================================`);
console.log(`  Building TracerNest Release Packages v${version} for SourceForge`);
console.log(`================================================================\n`);

// 1. Build and Test
console.log(`[1/6] Compiling TypeScript and verifying test suite...`);
try {
  execSync('npm run build', { cwd: rootDir, stdio: 'inherit' });
  execSync('npm test', { cwd: rootDir, stdio: 'inherit' });
} catch (err) {
  console.error(`\n❌ Build or test failed! Aborting release packaging.`);
  process.exit(1);
}

// 2. Prepare Release Directories
const releaseBaseDir = path.join(rootDir, 'release');
const releaseDir = path.join(releaseBaseDir, `v${version}`);
const stagingDir = path.join(releaseBaseDir, '.staging');

if (fs.existsSync(stagingDir)) {
  fs.rmSync(stagingDir, { recursive: true, force: true });
}
if (!fs.existsSync(releaseDir)) {
  fs.mkdirSync(releaseDir, { recursive: true });
}

// 3. Stage Full Release Package
console.log(`\n[2/6] Staging files for full TracerNest release bundle...`);
const fullBundleDir = path.join(stagingDir, `tracernest-logger-v${version}`);
fs.mkdirSync(fullBundleDir, { recursive: true });

const copyFilter = (src) => {
  const rel = path.relative(rootDir, src);
  if (rel.includes('node_modules') || rel.includes('.git') || rel.includes('release')) return false;
  if (rel.includes('tests') || rel.includes('.test.') || rel.includes('demo.')) return false;
  if (rel.endsWith('.sqlite') || rel.endsWith('.sqlite-wal') || rel.endsWith('.sqlite-shm') || rel.endsWith('.key')) return false;
  if (rel.includes('.DS_Store') || rel.includes('Thumbs.db')) return false;
  return true;
};

// Copy directories
const dirsToCopy = ['dist', 'src', 'integrations', 'assets', 'docs'];
for (const dir of dirsToCopy) {
  const src = path.join(rootDir, dir);
  const dest = path.join(fullBundleDir, dir);
  if (fs.existsSync(src)) {
    fs.cpSync(src, dest, { recursive: true, filter: copyFilter });
  }
}

// Copy root metadata files
const filesToCopy = ['package.json', 'package-lock.json', 'LICENSE', 'README.md', 'CHANGELOG.md', 'socket.yml'];
for (const file of filesToCopy) {
  const src = path.join(rootDir, file);
  const dest = path.join(fullBundleDir, file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, dest);
  }
}

// 4. Stage Standalone Laravel Bridge Package
console.log(`[3/6] Staging standalone TracerNest Laravel 13 PHP Bridge bundle...`);
const laravelBundleDir = path.join(stagingDir, `tracernest-laravel-bridge-v${version}`);
fs.mkdirSync(laravelBundleDir, { recursive: true });

const laravelSrc = path.join(rootDir, 'integrations', 'laravel');
fs.cpSync(laravelSrc, laravelBundleDir, { recursive: true });

// Add docs/laravel.md as README.md inside the Laravel bridge bundle
const laravelDocSrc = path.join(rootDir, 'docs', 'laravel.md');
if (fs.existsSync(laravelDocSrc)) {
  fs.copyFileSync(laravelDocSrc, path.join(laravelBundleDir, 'README.md'));
}
fs.copyFileSync(path.join(rootDir, 'LICENSE'), path.join(laravelBundleDir, 'LICENSE'));

// 5. Create Archives
console.log(`[4/6] Creating compressed release archives...`);

// Helper to run tar
const createTarArchive = (sourceDir, targetArchive, isZip = false) => {
  const parent = path.dirname(sourceDir);
  const baseName = path.basename(sourceDir);
  const targetPath = path.resolve(targetArchive);
  if (isZip) {
    execFileSync('tar', ['-a', '-c', '-f', targetPath, baseName], { cwd: parent, stdio: 'pipe' });
  } else {
    execFileSync('tar', ['-czf', targetPath, baseName], { cwd: parent, stdio: 'pipe' });
  }
};

const fullZip = path.join(releaseDir, `tracernest-logger-v${version}.zip`);
const fullTarGz = path.join(releaseDir, `tracernest-logger-v${version}.tar.gz`);
createTarArchive(fullBundleDir, fullZip, true);
createTarArchive(fullBundleDir, fullTarGz, false);

const laravelZip = path.join(releaseDir, `tracernest-laravel-bridge-v${version}.zip`);
const laravelTarGz = path.join(releaseDir, `tracernest-laravel-bridge-v${version}.tar.gz`);
createTarArchive(laravelBundleDir, laravelZip, true);
createTarArchive(laravelBundleDir, laravelTarGz, false);

// 6. Generate NPM Pack Tarball
console.log(`[5/6] Generating official NPM pack tarball...`);
const npmCacheDir = path.join(rootDir, '.npm-cache');
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
execFileSync(npmCmd, ['pack', '--pack-destination', releaseDir, '--cache', npmCacheDir], {
  cwd: rootDir,
  stdio: 'pipe',
  shell: process.platform === 'win32'
});

// 7. Generate README.txt & Checksums
console.log(`[6/6] Generating SourceForge release notes and SHA256 checksums...`);

const releaseNotesContent = `================================================================================
TracerNest Logger v${version} - Official SourceForge Release
================================================================================

Project:       TracerNest (tracernest-logger)
Version:       ${version}
Website:       https://tracernest.info/
Documentation: https://tracernest.info/blogs.html
License:       Apache-2.0
Repository:    https://github.com/ankit-kumar-khandelwal/tracernest-logger

--------------------------------------------------------------------------------
RELEASE ARCHIVES OVERVIEW
--------------------------------------------------------------------------------

1. tracernest-logger-${version}.tgz
   - Official NPM distribution tarball.
   - For offline or air-gapped installation:
     npm install ./tracernest-logger-${version}.tgz

2. tracernest-logger-v${version}.zip
   - Complete production distribution package for Windows / macOS.
   - Contains compiled distribution (dist/), source code (src/), Laravel bridge
     (integrations/laravel/), documentation, assets, and project files.

3. tracernest-logger-v${version}.tar.gz
   - Complete production distribution package for Linux / Unix server environments.
   - Unpack with: tar -xzf tracernest-logger-v${version}.tar.gz

4. tracernest-laravel-bridge-v${version}.zip
   - Standalone PHP Monolog & HTTP middleware bridge for Laravel 13, 12, and 11.
   - Contains TracerNestController, TracerNestMiddleware, TracerNestMonologHandler,
     artisan install command, routes, and embedded dashboard UI.

5. tracernest-laravel-bridge-v${version}.tar.gz
   - Standalone Laravel 13/12/11 PHP bridge tarball for Linux server deployments.

6. SHA256SUMS.txt
   - Cryptographic SHA-256 hashes of all release files for download verification.

--------------------------------------------------------------------------------
VERIFYING DOWNLOAD INTEGRITY
--------------------------------------------------------------------------------

Linux / macOS:
  sha256sum -c SHA256SUMS.txt

Windows PowerShell:
  Get-FileHash -Algorithm SHA256 <filename>

--------------------------------------------------------------------------------
KEY HIGHLIGHTS & ARCHITECTURE
--------------------------------------------------------------------------------
* Zero extra open network ports (mounts directly into your existing app port).
* Zero runtime npm dependencies (dependencies: {}).
* Native SQLite WAL storage (Node.js >= 22.5.0) with auto-migration to private MySQL.
* Hardware-accelerated AES-256-GCM authenticated payload encryption at rest.
* Complete Dashboard RBAC (admin, operator, auditor, viewer) & User Login Security (scrypt, HttpOnly signed sessions, dual login throttling).
* Built-in log stream, full inspector dialog, terminal logs & server health diagnostics.
* Full-stack Laravel 13 PHP bridge with unified request correlation IDs.

================================================================================
`;

fs.writeFileSync(path.join(releaseDir, 'README.txt'), releaseNotesContent, 'utf8');

// Generate SHA256SUMS.txt
const releaseFiles = fs.readdirSync(releaseDir)
  .filter(f => f !== 'SHA256SUMS.txt')
  .sort();

let sha256Output = '';
const fileSummary = [];

for (const fileName of releaseFiles) {
  const filePath = path.join(releaseDir, fileName);
  const stat = fs.statSync(filePath);
  const buffer = fs.readFileSync(filePath);
  const hash = crypto.createHash('sha256').update(buffer).digest('hex');
  sha256Output += `${hash}  ${fileName}\n`;

  const sizeKb = (stat.size / 1024).toFixed(1);
  fileSummary.push({
    file: fileName,
    size: `${sizeKb} KB`,
    sha256: hash
  });
}

fs.writeFileSync(path.join(releaseDir, 'SHA256SUMS.txt'), sha256Output, 'utf8');

// Cleanup staging
fs.rmSync(stagingDir, { recursive: true, force: true });

// Print Summary Table
console.log(`\n================================================================`);
console.log(`  SourceForge Release Packages Built Successfully!`);
console.log(`  Directory: ${releaseDir}`);
console.log(`================================================================\n`);

console.table(fileSummary);

console.log(`\n----------------------------------------------------------------`);
console.log(`HOW TO UPLOAD TO SOURCEFORGE:`);
console.log(`----------------------------------------------------------------`);
console.log(`Option A: SourceForge Web Interface`);
console.log(`  1. Log into SourceForge and navigate to your project:`);
console.log(`     https://sourceforge.net/projects/tracernest/ (or your project URL)`);
console.log(`  2. Click the "Files" tab.`);
console.log(`  3. Click "Add Folder" and name it "v${version}".`);
console.log(`  4. Drag and drop all files from:`);
console.log(`     ${releaseDir}`);
console.log(`\nOption B: SFTP / SCP Command Line`);
console.log(`  scp -r "${releaseDir}/*" <username>@frs.sourceforge.net:/home/frs/project/<project-name>/v${version}/`);
console.log(`\nOption C: Rsync`);
console.log(`  rsync -avP -e ssh "${releaseDir}/" <username>@frs.sourceforge.net:/home/frs/project/<project-name>/v${version}/`);
console.log(`================================================================\n`);
