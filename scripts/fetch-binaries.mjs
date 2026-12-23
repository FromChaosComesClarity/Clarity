#!/usr/bin/env node
'use strict';
/*
 * Fetches the prebuilt helper binaries (ffmpeg, ffprobe, yt-dlp, gogdl, legendary, comet)
 * that the suite needs at runtime but that are too large to keep in git. They live as one
 * checksum-pinned tarball per host on a GitHub Release of this repo.
 *
 * Idempotent: if all binaries are already present it does nothing, so local builds never
 * re-download. Runs from `postinstall` and before `dist`.
 *
 * Which directory they land in comes from the platform backend, so build tooling and the
 * running app can never disagree about where they are.
 */

import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require   = createRequire(import.meta.url);

let host;
try { host = require('../packages/core/platform/index.js'); }
catch (e) { console.error(`\n✗ ${e.message}`); process.exit(1); }

const BIN_DIR  = join(__dirname, '..', 'assets', 'bin', host.binDirName);
const REQUIRED = ['ffmpeg', 'ffprobe', 'yt-dlp', 'gogdl', 'legendary', 'comet'];
const OPENBOR  = ['openbor/borplayer', 'openbor/anybor_libretro.so', 'openbor/ANYBOR-LICENSES.txt'];

// Pinned release asset + its SHA256. Bump the tag and hash together when a binary set
// changes.
//
// gogdl in the tarball is OUR BUILD, from the fork, it carries fixes that are not in
// upstream 1.2.1 (CDN failover on a corrupt chunk, bounded secure-link retries, non-blocking
// telemetry, API timeouts). These binaries are gitignored, so the tarball is the only place
// they live: point this at the upstream build and a clean checkout would quietly lose all of
// it. Rebuild from the fork and publish a new binaries-vN before bumping. Upstream gogdl is
// NOT a stopgap: 1.3.0 picked up our CDN rotation but still verifies the chunk checksum
// outside the retry loop, still blocks on the telemetry queue, and still recurses without a
// limit in get_secure_link while dropping `root`. That is three known download-hanging bugs.
//
// Each archive is expected to contain every name in its `files`.
//
// openbor is built by native/openbor/build.sh, in a container old enough for Clarity's glibc floor.
//
// ⚠️ Do not delete the binaries-mac-v1/v2 releases from this repository. Clarity-Mac still
// downloads its helper binaries from binaries-mac-v2 here, even though this edition no longer
// reads them.
const SOURCES = {
    linux: [
        {
            url:    'https://github.com/FromChaosComesClarity/Clarity/releases/download/binaries-v2/clarity-binaries-v2.tar.gz',
            sha256: '876eecaeda3228ee24288c1fae0b87b8f2ed9b1775b1ce48c2d5ad47cc93b3bf',
            files:  REQUIRED,
        },
        {
            url:    'https://github.com/FromChaosComesClarity/Clarity/releases/download/openbor-v1/openbor-v1.tar.gz',
            sha256: 'c46ca0d5ef52f97f3bae3b63b86a5d74e05624f21edca9a7fe2ac69ba0835e42',
            files:  OPENBOR,
        },
    ],
};

const presentIn   = names => names.every(name => existsSync(join(BIN_DIR, name)));
const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex');

function main() {
    const sources = SOURCES[host.id];
    if (!sources) {
        console.warn(
            `\n⚠ No helper-binary tarball published for "${host.id}" yet.\n` +
            `  Build one containing ${REQUIRED.join(', ')} and add it to SOURCES in this file.\n` +
            `  The suite will not be able to download or launch store games until then.\n`);
        return;   // deliberately not fatal: lets a fresh checkout install its deps first
    }
    for (const source of sources) fetchBundle(source);
}

function fetchBundle({ url, sha256: expected, files }) {
    const name = basename(url);
    if (presentIn(files)) {
        console.log(`• ${name}: already present (${host.binDirName}), skipping fetch`);
        return;
    }
    console.log(`• fetching ${name} for ${host.id} …`);
    mkdirSync(BIN_DIR, { recursive: true });
    const tmp = join(tmpdir(), `clarity-${name}`);

    try {
        execFileSync('curl', ['-fL', '--retry', '3', '-o', tmp, url], { stdio: 'inherit' });
    } catch {
        console.error(`\n✗ download failed: ${url}\n  Check the release exists, then re-run \`npm run fetch-bin\`.`);
        process.exit(1);
    }

    const got = sha256(tmp);
    if (got !== expected) {
        rmSync(tmp, { force: true });
        console.error(`\n✗ checksum mismatch\n  expected ${expected}\n  got      ${got}`);
        process.exit(1);
    }

    execFileSync('tar', ['-xzf', tmp, '-C', BIN_DIR], { stdio: 'inherit' });
    rmSync(tmp, { force: true });
    const missing = files.filter(n => !existsSync(join(BIN_DIR, n)));
    if (missing.length) {
        console.error(`\n✗ extraction completed but these are still missing: ${missing.join(', ')}`);
        process.exit(1);
    }
    execFileSync('chmod', ['+x', ...files.filter(n => !n.endsWith('.txt')).map(n => join(BIN_DIR, n))]);
    console.log(`• ${name}: ready`);
}

main();
