#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { SqlStore } from '../security/sql-store';
import { UserStore } from '../security/user-store';

function generateSecurePassword(): string {
  // Generates high-entropy secure temporary password e.g. TNL-9B4A!xQ7d#3f
  const part1 = randomBytes(3).toString('hex').toUpperCase();
  const part2 = randomBytes(3).toString('base64url');
  const part3 = randomBytes(2).toString('hex');
  return `TNL-${part1}!${part2}#${part3}`;
}

export async function runReset(cliArgs: string[] = process.argv.slice(2)): Promise<void> {
  if (cliArgs.includes('--help') || cliArgs.includes('-h')) {
    console.log('\n================================================================================');
    console.log('🪺  TracerNest-Logger Administrator Security Reset Utility');
    console.log('================================================================================');
    console.log(`
Usage:
  npx tracernest-reset-admin [options]

Options:
  --dir, -d <folder>      Folder directory where database files are stored (default: ./.tracernest)
  --sqlite, -s <path>     Path to the SQLite database file (default: ./.tracernest/tracernest-logger.sqlite)
  --sql <path>            Path to the export SQL file (default: ./.tracernest/tracernest-logger.sql)
  --prefix, -p <prefix>   Database table prefix (e.g. tracernest_ or logg_vault_)
  --dialect <dialect>     Database dialect: sqlite, mysql, or postgres
  --pg-url <url>          PostgreSQL connection string (postgres:// or postgresql://)
  --username, -u <name>   Administrator username to create or reset (default: admin)
  --password, -P <pass>   Set a custom password (>= 6 chars) directly without prompts
  --clear, --reset-all    Clear all existing users & active sessions before creating/updating admin
  --keep-users            Preserve other existing user accounts when resetting admin
  --random                Generate a random one-time temporary password (requires change on login)
  --yes, -y               Skip interactive prompts cleanly
  --help, -h              Display this help manual

Examples:
  npx tracernest-reset-admin
  npx tracernest-reset-admin --clear --username admin --password MyNewStrongPassword123
  npx tracernest-reset-admin --dir ./.tracernest --prefix tracenest_ --clear
  npx tracernest-reset-admin --dialect postgres --pg-url postgres://user:pass@localhost:5432/tracernest --clear
`);
    process.exit(0);
  }

  function getArg(flag: string, shortFlag?: string): string | undefined {
    for (let i = 0; i < cliArgs.length; i++) {
      if (cliArgs[i] === flag || (shortFlag && cliArgs[i] === shortFlag)) {
        return cliArgs[i + 1];
      }
      if (cliArgs[i].startsWith(flag + '=')) {
        return cliArgs[i].slice(flag.length + 1);
      }
    }
    return undefined;
  }

  console.log('\n================================================================================');
  console.log('🪺  TracerNest-Logger Administrator Security Reset Utility');
  console.log('================================================================================');

  const dataDir =
    getArg('--dir', '-d') ||
    getArg('--folder') ||
    getArg('--storage-dir') ||
    './.tracernest';

  const sqlitePath =
    getArg('--sqlite', '-s') ||
    `${dataDir}/tracernest-logger.sqlite`;

  const sqlPath =
    getArg('--sql') ||
    `${dataDir}/tracernest-logger.sql`;

  const tablePrefix = getArg('--prefix', '-p') || undefined;
  const rawDialect = (getArg('--dialect') || 'sqlite').toLowerCase();
  const dialect: 'sqlite' | 'mysql' | 'postgres' =
    rawDialect === 'mysql' ? 'mysql' :
    (rawDialect === 'postgres' || rawDialect === 'postgresql') ? 'postgres' :
    'sqlite';
  const pgUrl = getArg('--pg-url');

  let targetUsername = (getArg('--username', '-u') || 'admin').trim().toLowerCase();
  let customPassword = getArg('--password', '-P') ?? getArg('--pass');
  const forceRandom = cliArgs.includes('--random');
  const skipPrompts = cliArgs.includes('--yes') || cliArgs.includes('-y') || !process.stdin.isTTY || !process.stdout.isTTY;

  let clearExisting = cliArgs.includes('--clear') || cliArgs.includes('--reset-all');
  const explicitKeep = cliArgs.includes('--keep-users');

  if (!skipPrompts && customPassword === undefined && !forceRandom) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const enteredUser = (await rl.question(`  Administrator username [${targetUsername}]: `)).trim();
      if (enteredUser) {
        targetUsername = enteredUser.toLowerCase();
      }
      const enteredPass = (await rl.question('  New password (min 6 chars, press Enter to auto-generate temporary password): ')).trim();
      if (enteredPass) {
        customPassword = enteredPass;
      }
      if (!clearExisting && !explicitKeep) {
        const enteredClear = (await rl.question('  Reset all existing users & active sessions first? [Y/n]: ')).trim().toLowerCase();
        clearExisting = enteredClear === '' || enteredClear === 'y' || enteredClear === 'yes';
      }
    } finally {
      rl.close();
    }
  } else if (!explicitKeep && clearExisting) {
    clearExisting = true;
  }

  const isCustomPassword = Boolean(customPassword && !forceRandom);
  const chosenPassword = isCustomPassword ? String(customPassword) : generateSecurePassword();

  const sqlStore = new SqlStore({
    dataDir,
    sqliteFilePath: sqlitePath,
    sqlFilePath: sqlPath,
    dialect,
    ...(pgUrl ? { postgres: { connectionString: pgUrl } } : {}),
    tablePrefix,
    skipSqlRestore: true
  });

  const userStore = new UserStore(sqlStore);

  try {
    await sqlStore.flushPendingWrites();

    const adminUser = userStore.resetOrCreateAdmin({
      username: targetUsername,
      password: chosenPassword,
      mustChangePassword: !isCustomPassword,
      clearExisting
    });

    await sqlStore.flushPendingWrites();

    console.log(`\n  Target Username            : ${adminUser.username}`);
    console.log(`  Role                       : ${adminUser.role}`);
    console.log(`  Reset All Existing Users   : ${clearExisting ? 'Yes (previous users & sessions cleared)' : 'No (existing users preserved)'}`);
    if (isCustomPassword) {
      console.log('  Password Mode              : Custom password configured (ready for immediate login)\n');
    } else {
      console.log(`  Temporary One-Time Password: ${chosenPassword}\n`);
    }
    console.log('--------------------------------------------------------------------------------');
    console.log('  ⚠️  SECURITY POLICY ENFORCED:');
    console.log('  1. Web reset remains disabled in the dashboard (CLI-only recovery).');
    if (isCustomPassword) {
      console.log('  2. Sign in immediately with your configured administrator password.');
    } else {
      console.log('  2. Temporary password requires setting a permanent password on first login.');
    }
    console.log('  3. Prior active sessions have been invalidated (re-login required).');
    console.log('================================================================================\n');
  } catch (err: any) {
    console.error('❌ Failed to reset administrator password:', err?.message || err);
    throw err;
  } finally {
    sqlStore.close();
  }
}

if (require.main === module) {
  runReset().catch(() => process.exit(1));
}
