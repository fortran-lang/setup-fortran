import * as core from "@actions/core";
import * as exec from "@actions/exec";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Arch, type InstallationResult } from "../../types";
import { resolveVersion } from "../../resolve_version";
import type { Inputs } from "../../types";
import { indexFetchFailed } from "../../apt_sources";
import {
  cacheKeySuffix,
  restoreCompilerCache,
  saveCompilerCache,
} from "../../cache_validation";

// Make sure the versions are always in descending order. The first one will be
// used as the default if no version was specified by the user.
export const SUPPORTED_VERSIONS = {
  [Arch.X64]: ["16", "15", "14", "13", "12", "11", "10", "9"],
  [Arch.ARM64]: ["16", "15", "14", "13", "12", "11", "10", "9"],
} as const satisfies Record<Arch, readonly string[]>;

// Linuxbrew is preinstalled on the GitHub Ubuntu runner images.
const LINUXBREW_PREFIX = "/home/linuxbrew/.linuxbrew";

// apt's candidate for gcc-<major> is a real release when its version starts
// with the full release (15.2.0-...). Pre-release snapshots start with the
// major version and a date (16-20260315-...), e.g. gcc-16 on jammy/noble.
export function isReleaseCandidate(
  major: string,
  candidate: string | undefined,
): boolean {
  return (
    candidate !== undefined && new RegExp(`^${major}\\.\\d`).test(candidate)
  );
}

const CACHE_SCHEMA_VERSION = "v2";

function aptCacheKey(
  inputs: Inputs,
  version: string,
  revision: string,
): string {
  const key = [
    "apt-gfortran",
    CACHE_SCHEMA_VERSION,
    revision,
    inputs.osVersion,
    inputs.arch,
    version,
  ].join("-");
  return key + cacheKeySuffix();
}

function aptCacheDir(inputs: Inputs, version: string): string {
  return path.join(
    process.env.RUNNER_TEMP ?? os.tmpdir(),
    "setup-fortran",
    "apt",
    "gfortran",
    inputs.osVersion,
    inputs.arch,
    version,
  );
}

function aptCacheOptions(cacheDir: string): string[] {
  return ["-o", `Dir::Cache::archives=${cacheDir}`];
}

const APT_TIMEOUT_OPTS: string[] = [
  "-o",
  "Acquire::http::Timeout=30",
  "-o",
  "Acquire::http::ConnectTimeout=20",
  "-o",
  "Acquire::https::Timeout=30",
  "-o",
  "Acquire::https::ConnectTimeout=20",
  "-o",
  "Acquire::Retries=0",
];

export async function installDebian(
  inputs: Inputs,
): Promise<InstallationResult> {
  const version = resolveVersion(inputs, SUPPORTED_VERSIONS);
  core.info(`Installing GFortran ${version} on Linux (${inputs.arch})...`);

  const packages = [`gcc-${version}`, `g++-${version}`, `gfortran-${version}`];
  const cacheDir = aptCacheDir(inputs, version);
  const cachePaths = [cacheDir];

  // Refresh the package index, then ask apt whether the base archive
  // already provides the requested gcc/gfortran version, adding the PPA
  // only when it does not. Deciding on a freshly updated index (rather than
  // the one baked into the runner image) keeps the answer correct on stale
  // or cleared lists too — no per-release thresholds to maintain.
  await aptGetUpdateWithRetry();
  const baseArchiveCandidate = await candidateVersion(`gfortran-${version}`);
  if (baseArchiveCandidate === undefined) {
    core.info(
      `GFortran ${version} is not in the base archive; adding ppa:ubuntu-toolchain-r/test...`,
    );
    await addAptRepositoryWithRetry("ppa:ubuntu-toolchain-r/test");
    await aptGetUpdateWithRetry(true);
  }

  // Prefer apt when it has a real release. A dated snapshot is a preview of
  // the next GCC and not what pinning a major version should install, so it
  // falls back to Linuxbrew; so does a version apt does not carry at all.
  const revision = await candidateVersion(`gfortran-${version}`);
  if (!isReleaseCandidate(version, revision)) {
    core.info(
      revision === undefined
        ? `No apt candidate for gfortran-${version}; installing via Linuxbrew instead.`
        : `apt only offers ${revision} for gfortran-${version}, which is a pre-release snapshot; installing via Linuxbrew instead.`,
    );
    return installLinuxBrew(inputs, version);
  }

  // APT expects this directory to exist beneath its archive directory.
  fs.mkdirSync(path.join(cacheDir, "partial"), { recursive: true });

  const plan = await downloadPlan(packages, cacheDir);
  const cacheKey =
    revision && plan && plan.files > 0
      ? aptCacheKey(inputs, version, `${revision}-${plan.fingerprint}`)
      : undefined;
  let cacheHit: string | undefined;
  if (cacheKey) {
    try {
      cacheHit = await restoreCompilerCache(inputs.cache, cachePaths, cacheKey);
    } catch (err) {
      core.info(
        `Could not restore the GFortran package cache; proceeding without it: ${String(err)}`,
      );
    }
    // restoreCache also returns prefix matches, so a hit is not necessarily the
    // entry we asked for. Installing from another revision's packages can only
    // fail, so drop it and start from an empty directory.
    if (cacheHit && cacheHit !== cacheKey) {
      core.info(
        `Cache restored ${cacheHit} instead of ${cacheKey}; ignoring it.`,
      );
      fs.rmSync(cacheDir, { recursive: true, force: true });
      fs.mkdirSync(path.join(cacheDir, "partial"), { recursive: true });
      cacheHit = undefined;
    }
  } else if (!revision || !plan) {
    core.info(
      `Could not determine the GFortran ${version} packages to download; skipping the package cache.`,
    );
  } else {
    core.info(
      `GFortran ${version} is already installed with nothing to download; skipping the package cache.`,
    );
  }

  let cacheUsed = false;
  if (cacheHit) {
    core.info(`Cache hit for ${cacheHit}, installing from cache...`);
    try {
      await aptGetInstallFromCache(packages, cacheDir);
      await verifyInstalledToolchain(version);
      cacheUsed = true;
    } catch (err) {
      core.info(
        `Cached GFortran packages were incomplete or invalid; ` +
          `falling back to an online installation: ${String(err)}`,
      );
      await aptGetInstallWithRetry(packages, cacheDir);
      await verifyInstalledToolchain(version);
    }
  } else {
    await aptGetInstallWithRetry(packages, cacheDir);
    await verifyInstalledToolchain(version);
    if (cacheKey) {
      try {
        if (inputs.cache) await prepareCacheForSave(cacheDir);
        await saveCompilerCache(inputs.cache, cachePaths, cacheKey);
      } catch (err) {
        core.info(`Could not save the GFortran package cache: ${String(err)}`);
      }
    }
  }

  await exec.exec("sudo", [
    "update-alternatives",
    "--install",
    "/usr/bin/gcc",
    "gcc",
    `/usr/bin/gcc-${version}`,
    "100",
    "--slave",
    "/usr/bin/gfortran",
    "gfortran",
    `/usr/bin/gfortran-${version}`,
  ]);

  const resolvedVersion = await resolveInstalledVersion(version);
  core.info(`GFortran ${resolvedVersion} installed successfully.`);
  const result = {
    version: resolvedVersion,
    fc: `gfortran-${version}`,
    cc: `gcc-${version}`,
    cxx: `g++-${version}`,
    cacheHit: cacheUsed,
  };
  return result;
}

function linuxBrewEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  const bin = path.posix.join(LINUXBREW_PREFIX, "bin");
  env.PATH = [bin, env.PATH].filter(Boolean).join(":");
  env.HOMEBREW_NO_AUTO_UPDATE = "1";
  return env;
}

// Installs gfortran from Homebrew on Linux. Used when apt carries no release
// for the requested major (a preview snapshot only, or nothing at all).
async function installLinuxBrew(
  inputs: Inputs,
  version: string,
): Promise<InstallationResult> {
  core.info(
    `Installing GFortran ${version} on Linux (${inputs.arch}) via Linuxbrew...`,
  );
  const brew = path.posix.join(LINUXBREW_PREFIX, "bin", "brew");
  core.addPath(path.posix.join(LINUXBREW_PREFIX, "bin"));

  // The runner image's Homebrew can lag behind the formulae: releases before
  // cb38f8f6 (2026-12-07) generate a specs file that GCC < 11 rejects (see
  // repairMalformedGccSpecs). Best effort - a failed update must not prevent
  // the install attempt.
  if (parseInt(version, 10) < 11) {
    const updateExitCode = await exec.exec(brew, ["update"], {
      ignoreReturnCode: true,
      env: linuxBrewEnv(),
    });
    if (updateExitCode !== 0) {
      core.info("brew update failed; continuing with the installed Homebrew.");
    }
  }

  await brewInstallWithRetry(brew, `gcc@${version}`);

  if (parseInt(version, 10) >= 15) {
    // GCC 15+ needs a newer assembler than the runner's system binutils.
    await brewInstallWithRetry(brew, "binutils");
    const binutilsPrefix = await brewPrefix(brew, "binutils");
    core.addPath(path.posix.join(binutilsPrefix, "bin"));
  }

  const brewPrefixDir = await brewPrefix(brew);
  const binDir = path.posix.join(brewPrefixDir, "bin");
  const fc = path.posix.join(binDir, `gfortran-${version}`);
  const cc = path.posix.join(binDir, `gcc-${version}`);
  const cxx = path.posix.join(binDir, `g++-${version}`);

  await repairMalformedGccSpecs(
    cc,
    path.posix.join(brewPrefixDir, "lib", "gcc", version),
  );

  // A build dependency may have linked an unversioned driver from another GCC;
  // point the unversioned names at the version the user asked for.
  for (const [driver, target] of [
    ["gfortran", fc],
    ["gcc", cc],
    ["g++", cxx],
  ] as const) {
    await exec.exec("ln", ["-sf", target, path.posix.join(binDir, driver)]);
  }

  const resolvedVersion = await resolveBrewVersion(fc);
  core.info(
    `GFortran ${resolvedVersion} installed successfully via Linuxbrew.`,
  );
  return { version: resolvedVersion, fc, cc, cxx, cacheHit: false };
}

async function probeCompiler(
  binary: string,
): Promise<{ exitCode: number; output: string }> {
  let output = "";
  const exitCode = await exec.exec(binary, ["--version"], {
    ignoreReturnCode: true,
    silent: true,
    listeners: {
      stdout: (data: Buffer) => (output += data.toString()),
      stderr: (data: Buffer) => (output += data.toString()),
    },
  });
  return { exitCode, output };
}

// Homebrew's GCC post-install writes a specs file next to libgcc. Releases
// before cb38f8f6 (2026-12-07) ended it with two blank lines for GCC < 11,
// which GCC reads as a nameless spec and rejects with "specs file malformed".
// Trim those lines first so Homebrew's include/lib/rpath stanzas survive, and
// fall back to removing the file (GCC's built-in specs) if it is malformed for
// another reason.
async function repairMalformedGccSpecs(
  cc: string,
  specsDir: string,
): Promise<void> {
  const probe = await probeCompiler(cc);
  if (probe.exitCode === 0) return;
  if (!/specs file malformed/i.test(probe.output)) {
    throw new Error(`gcc driver ${cc} failed: ${probe.output.trim()}`);
  }

  const specs = path.posix.join(specsDir, "specs");
  if (fs.existsSync(specs)) {
    const content = fs.readFileSync(specs, "utf8");
    const trimmed = `${content.trimEnd()}\n`;
    if (trimmed !== content) {
      core.info(`Trimming trailing blank lines from ${specs}...`);
      fs.writeFileSync(specs, trimmed);
      const trimmedProbe = await probeCompiler(cc);
      if (trimmedProbe.exitCode === 0) return;
    }
  }

  core.info(`Removing malformed Homebrew specs file ${specs}...`);
  fs.rmSync(specs, { force: true });
  fs.rmSync(`${specs}.orig`, { force: true });

  const repaired = await probeCompiler(cc);
  if (repaired.exitCode !== 0) {
    throw new Error(
      `gcc driver ${cc} still fails after removing the specs file: ${repaired.output.trim()}`,
    );
  }
}

async function brewInstallWithRetry(
  brew: string,
  formula: string,
  maxAttempts = 3,
): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const exitCode = await exec.exec(brew, ["install", formula], {
      ignoreReturnCode: true,
      env: linuxBrewEnv(),
    });
    if (exitCode === 0) return;

    if (attempt === maxAttempts) {
      throw new Error(
        `brew install ${formula} failed after ${maxAttempts.toString()} attempts.`,
      );
    }

    const delaySeconds = attempt * 15;
    core.info(
      `brew install ${formula} failed (attempt ${attempt.toString()}/${maxAttempts.toString()}), retrying in ${delaySeconds.toString()}s...`,
    );
    await new Promise((resolve) => setTimeout(resolve, delaySeconds * 1000));
  }
}

async function brewPrefix(brew: string, formula?: string): Promise<string> {
  let output = "";
  await exec.exec(
    brew,
    formula === undefined ? ["--prefix"] : ["--prefix", formula],
    {
      env: linuxBrewEnv(),
      listeners: { stdout: (data: Buffer) => (output += data.toString()) },
    },
  );
  return output.trim();
}

async function resolveBrewVersion(fc: string): Promise<string> {
  let output = "";
  await exec.exec(fc, ["--version"], {
    listeners: { stdout: (data: Buffer) => (output += data.toString()) },
  });
  return output.trim();
}

async function aptGetInstallWithRetry(
  packages: string[],
  cacheDir: string,
  maxAttempts = 3,
): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await exec.exec("sudo", [
        "timeout",
        "--signal=TERM",
        "--kill-after=30s",
        "10m",
        "apt-get",
        "install",
        "-y",
        ...APT_TIMEOUT_OPTS,
        ...aptCacheOptions(cacheDir),
        ...packages,
      ]);
      return;
    } catch (err) {
      if (attempt === maxAttempts) throw err;
      core.info(
        `apt-get install failed (attempt ${attempt.toString()}/${maxAttempts.toString()}), retrying in ${(attempt * 10).toString()}s...`,
      );
      await new Promise((res) => setTimeout(res, attempt * 10_000));
    }
  }
}

async function prepareCacheForSave(cacheDir: string): Promise<void> {
  // APT may leave root-owned lock and partial-download metadata behind. They
  // are not reusable package data and can prevent the cache client from
  // archiving the directory as the unprivileged runner user.
  await exec.exec("sudo", ["chown", "-R", os.userInfo().username, cacheDir]);
  fs.rmSync(path.join(cacheDir, "lock"), { force: true });
  fs.rmSync(path.join(cacheDir, "partial"), {
    recursive: true,
    force: true,
  });
}

async function aptGetUpdateWithRetry(
  ppaFetchIsFatal = false,
  maxAttempts = 3,
): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let output = "";
    const exitCode = await exec.exec(
      "sudo",
      [
        "timeout",
        "--signal=TERM",
        "--kill-after=10s",
        "5m",
        "apt-get",
        "update",
        "-y",
        ...APT_TIMEOUT_OPTS,
      ],
      {
        ignoreReturnCode: true,
        listeners: {
          stdout: (data: Buffer) => {
            output += data.toString();
          },
          stderr: (data: Buffer) => {
            output += data.toString();
          },
        },
      },
    );

    // Repositories baked into the runner image that have nothing to do with
    // the toolchain (e.g. packages.microsoft.com returning a transient 403)
    // must not fail the job. A fetch failure of the ubuntu-toolchain-r PPA
    // index is retried, and fatal only when this update runs after the PPA
    // was just added — a leftover PPA from a previous step must not fail the
    // job where nothing needs it. Even on a cache hit the index must be
    // fresh: apt still needs it to resolve package names, so --no-download
    // would fail with "Unable to locate package". Note apt-get update can
    // exit 0 even when the PPA's index failed (it only logs a W: warning),
    // so the check has to happen before any early return on exit code.
    const ppaFetchFailed = indexFetchFailed(output, "ppa.launchpad");
    if (exitCode === 0 && !ppaFetchFailed) return;

    if (!ppaFetchFailed) {
      core.info(
        "apt-get update did not complete cleanly; continuing with cached/stale package index.",
      );
      return;
    }

    if (attempt === maxAttempts) {
      if (!ppaFetchIsFatal) {
        core.info(
          "The toolchain PPA's index still could not be fetched; continuing with the index as-is.",
        );
        return;
      }
      throw new Error(
        `apt-get update failed after ${maxAttempts.toString()} attempts with exit code ${exitCode.toString()}.`,
      );
    }
    core.info(
      `apt-get update failed (attempt ${attempt.toString()}/${maxAttempts.toString()}), retrying in ${(attempt * 10).toString()}s...`,
    );
    await new Promise((res) => setTimeout(res, attempt * 10_000));
  }
}

async function candidateVersion(pkg: string): Promise<string | undefined> {
  let output = "";
  const exitCode = await exec.exec("apt-cache", ["policy", pkg], {
    ignoreReturnCode: true,
    silent: true,
    listeners: {
      stdout: (data: Buffer) => {
        output += data.toString();
      },
    },
  });
  if (exitCode !== 0) return undefined;
  const candidate = /^\s*Candidate:\s*(\S+)/m.exec(output)?.[1];
  return candidate === "(none)" ? undefined : candidate;
}

interface DownloadPlan {
  files: number;
  fingerprint: string;
}

// What apt-get would download for these packages, as a short hash of the file
// names (they carry the package versions, so a dependency bump changes the
// hash). Returns undefined when apt-get cannot report the list; an empty plan
// means there is nothing to download because the packages are already installed.
async function downloadPlan(
  packages: string[],
  cacheDir: string,
): Promise<DownloadPlan | undefined> {
  let output = "";
  const exitCode = await exec.exec(
    "sudo",
    [
      "apt-get",
      "install",
      "-y",
      "-qq",
      "--print-uris",
      ...aptCacheOptions(cacheDir),
      ...packages,
    ],
    {
      ignoreReturnCode: true,
      silent: true,
      listeners: {
        stdout: (data: Buffer) => {
          output += data.toString();
        },
      },
    },
  );
  if (exitCode !== 0) return undefined;
  const files = [...output.matchAll(/^'[^']*'\s+(\S+)/gm)].map((m) => m[1]);
  const fingerprint = crypto
    .createHash("sha256")
    .update(files.sort().join("\n"))
    .digest("hex")
    .slice(0, 8);
  return { files: files.length, fingerprint };
}

async function aptGetInstallFromCache(
  packages: string[],
  cacheDir: string,
): Promise<void> {
  await exec.exec("sudo", [
    "apt-get",
    "install",
    "-y",
    "--no-download",
    ...aptCacheOptions(cacheDir),
    ...packages,
  ]);
}

async function verifyInstalledToolchain(version: string): Promise<void> {
  for (const tool of ["gcc", "g++", "gfortran"]) {
    await exec.exec(`${tool}-${version}`, ["--version"], { silent: true });
  }
}

async function addAptRepositoryWithRetry(
  ppa: string,
  maxAttempts = 3,
): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      // --no-update: skip add-apt-repository's own package-list refresh (a
      // global update on 22.04 that could trip over unrelated broken repos).
      // The index is refreshed right after by aptGetUpdateWithRetry instead.
      await exec.exec("sudo", [
        "add-apt-repository",
        "--yes",
        "--no-update",
        ppa,
      ]);
      return;
    } catch (err) {
      if (attempt === maxAttempts) throw err;
      core.info(
        `add-apt-repository failed (attempt ${attempt.toString()}/${maxAttempts.toString()}), retrying in ${(attempt * 5).toString()}s...`,
      );
      await new Promise((res) => setTimeout(res, attempt * 5_000));
    }
  }
}

async function resolveInstalledVersion(version: string): Promise<string> {
  let output = "";
  await exec.exec(`gfortran-${version}`, ["--version"], {
    listeners: {
      stdout: (data: Buffer) => {
        output += data.toString();
      },
    },
  });
  return output.trim();
}
