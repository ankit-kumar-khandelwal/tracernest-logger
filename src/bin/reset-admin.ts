#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { SqlStore } from '../security/sql-store';
import { UserStore } from '../security/user-store';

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
  --yes, -y               Skip interactive prompts cleanly
  --help, -h              Display this help manual

Examples:
  npx tracernest-reset-admin --clear
  npx tracernest-reset-admin --clear --username admin --password "<new-strong-password>"
  npx tracernest-reset-admin --dir ./.tracernest --prefix tracenest_ --clear
  npx tracernest-reset-admin --dialect postgres --pg-url "postgres://user@localhost:5432/tracernest" --clear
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
  let providedCred = getArg('--password', '-P') ?? getArg('--pass');
  const skipPrompts = cliArgs.includes('--yes') || cliArgs.includes('-y') || !process.stdin.isTTY || !process.stdout.isTTY;

  let clearExisting = cliArgs.includes('--clear') || cliArgs.includes('--reset-all');
  const explicitKeep = cliArgs.includes('--keep-users');

  if (!skipPrompts && providedCred === undefined) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const enteredUser = (await rl.question(`  Administrator username [${targetUsername}]: `)).trim();
      if (enteredUser) {
        targetUsername = enteredUser.toLowerCase();
      }
      const enteredCred = (await rl.question('  New password (min 6 chars, or leave blank with --clear to use Web Setup): ')).trim();
      if (enteredCred) {
        providedCred = enteredCred;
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

  const hasCustomPassword = typeof providedCred === 'string' && providedCred.length > 0;
  if (!hasCustomPassword && !clearExisting) {
    throw new Error('Provide --password <min-6-chars> to configure an administrator account, or pass --clear to reset users and enable Web Setup.');
  }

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

    if (hasCustomPassword) {
      const adminUser = userStore.resetOrCreateAdmin({
        username: targetUsername,
        password: String(providedCred),
        mustChangePassword: false,
        clearExisting
      });

      await sqlStore.flushPendingWrites();

      console.log(`\n  Target Username            : ${adminUser.username}`);
      console.log(`  Role                       : ${adminUser.role}`);
      console.log(`  Reset All Existing Users   : ${clearExisting ? 'Yes (previous users & sessions cleared)' : 'No (existing users preserved)'}`);
      console.log('  Password Mode              : Custom password configured (masked from terminal logs)\n');
      console.log('--------------------------------------------------------------------------------');
      console.log('  ⚠️  SECURITY POLICY ENFORCED:');
      console.log('  1. Web reset remains disabled in the dashboard (CLI-only recovery).');
      console.log('  2. Sign in immediately with your configured administrator password.');
      console.log('  3. Prior active sessions have been invalidated (re-login required).');
      console.log('================================================================================\n');
    } else {
      sqlStore.clearAllUsers();
      await sqlStore.flushPendingWrites();

      console.log('\n  Target State               : All existing users & active sessions cleared (0 accounts)');
      console.log('  Password Mode              : Web Setup re-enabled on next dashboard visit\n');
      console.log('--------------------------------------------------------------------------------');
      console.log('  ⚠️  SECURITY POLICY ENFORCED:');
      console.log('  1. Open the TracerNest dashboard to create your new administrator password.');
      console.log('  2. Prior active sessions have been invalidated (re-login required).');
      console.log('================================================================================\n');
    }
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
