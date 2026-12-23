import { resolve } from "node:path";
import { MIN_PASSWORD_LENGTH, setPassword } from "./auth.js";
import { openDb } from "./db.js";

const USAGE = "Usage: HOMEBASE_DATA=<folder> node password-cli.js <account email>";

const email = process.argv[2];
const dataDir = process.env.HOMEBASE_DATA;
if (!email || !dataDir) {
  console.error(USAGE);
  process.exit(1);
}

// Terminals wrap pasted text in these markers when bracketed paste is on.
const PASTE_MARKERS = /\u001b\[20[01]~/g;

// Typed at a hidden prompt, never as an argument, so the password stays out of shell history and the process list.
// A star per character shows that a paste or keystroke landed, and an empty Return is ignored, because a paste that
// ends in a newline followed by the user's own Return would otherwise submit an empty answer to the next prompt.
function askHidden(question: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    console.error("Run this in a terminal: it asks for the password at a hidden prompt.");
    process.exit(1);
  }
  process.stdout.write(question);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise((done) => {
    let answer = "";
    const onData = (chunk: string) => {
      for (const char of chunk.replace(PASTE_MARKERS, "")) {
        if (char === "\r" || char === "\n") {
          if (answer === "") continue;
          stdin.off("data", onData);
          stdin.setRawMode(false);
          stdin.pause();
          process.stdout.write("\n");
          done(answer);
          return;
        }
        if (char === "\u0003") {
          process.stdout.write("\n");
          process.exit(130);
        }
        if (char === "\u007f" || char === "\b") {
          if (answer === "") continue;
          answer = [...answer].slice(0, -1).join("");
          process.stdout.write("\b \b");
        } else {
          answer += char;
          process.stdout.write("*");
        }
      }
    };
    stdin.on("data", onData);
  });
}

const password = await askHidden("New password: ");
if (password.length < MIN_PASSWORD_LENGTH) {
  console.error(`The password needs at least ${MIN_PASSWORD_LENGTH} characters. Nothing was changed.`);
  process.exit(1);
}
if ((await askHidden("Type it again: ")) !== password) {
  console.error("The two passwords don't match. Nothing was changed.");
  process.exit(1);
}

const db = openDb(resolve(dataDir));
const changed = await setPassword(db, email, password);
db.close();
if (!changed) {
  console.error(`No account uses the email "${email}". It must match exactly, capitals included. Nothing was changed.`);
  process.exit(1);
}
console.log(`Password changed for ${email}. Every device has been signed out, so sign in again with the new one.`);
