import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createBackup, latestBackup, restoreBackup, verifyBackup } from "./backup.js";
import { BACKUP_POLICY } from "./backups.js";
import { writeReadableCopy } from "./readable.js";

// Notes and the password's hash are for this user's eyes, whatever the system's default for new files is.
process.umask(0o077);

const USAGE = `Usage (HOMEBASE_BACKUPS defaults to the backups folder inside HOMEBASE_DATA, as for the server):
  HOMEBASE_DATA=<folder> [HOMEBASE_BACKUPS=<folder>] node backup-cli.js create
  HOMEBASE_DATA=<folder> [HOMEBASE_BACKUPS=<folder>] node backup-cli.js restore <empty data folder>
  HOMEBASE_DATA=<folder> node backup-cli.js export <folder for a Markdown and CSV copy>`;

const [command, first] = process.argv.slice(2);
const dataDir = process.env.HOMEBASE_DATA;
const dest = process.env.HOMEBASE_BACKUPS || (dataDir ? join(dataDir, "backups") : undefined);

function usage(): never {
  console.error(USAGE);
  process.exit(1);
}

if (command === "create") {
  if (!dataDir || !dest) usage();
  // A missing parent usually means a backup disk isn't plugged in. Creating the path would quietly
  // put "backups" on the same disk as the data they are meant to protect.
  if (!existsSync(dirname(resolve(dest)))) {
    console.error(`${dirname(resolve(dest))} is missing. Is the backup disk connected?`);
    process.exit(1);
  }
  const { path } = createBackup(resolve(dataDir), resolve(dest), BACKUP_POLICY);
  const { pages, files } = verifyBackup(path);
  console.log(`Backup verified: ${pages} pages, ${files} files, ${path}`);
} else if (command === "restore") {
  if (!dataDir || !dest) usage();
  const snapshot = latestBackup(resolve(dest));
  if (!snapshot || !first) {
    console.error(snapshot ? "Name an empty folder to restore into." : "No backups found.");
    process.exit(1);
  }
  restoreBackup(snapshot, resolve(first));
  console.log(`Restored ${snapshot} into ${resolve(first)}`);
} else if (command === "export") {
  if (!dataDir || !first) usage();
  // Files are linked from the data folder, so the copy stays readable for as long as that folder is there.
  const { pages, tables } = writeReadableCopy(resolve(dataDir), resolve(first), join(resolve(dataDir), "files"));
  console.log(`Readable copy written: ${pages} pages and tables, ${tables} of them tables, in ${resolve(first)}`);
} else {
  usage();
}
