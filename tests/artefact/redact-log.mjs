#!/usr/bin/env node
/**
 * Redact MADEK_TOKEN / MADEK_JVM_PASSWORD from a text log.
 * `redact-log.mjs <file>` rewrites in place; `redact-log.mjs <src> <dest>`
 * appends the redacted `src` to `dest`.
 */
import fs from 'node:fs';
import { currentSecrets, redactText } from './load-env.mjs';

const [src, dest] = process.argv.slice(2);
if (!src) {
  process.stderr.write('usage: redact-log.mjs <file> [<append-to>]\n');
  process.exit(2);
}
const redacted = redactText(fs.readFileSync(src, 'utf8'), currentSecrets());
if (dest) fs.appendFileSync(dest, redacted);
else fs.writeFileSync(src, redacted);
