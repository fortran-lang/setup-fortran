import * as core from "@actions/core";
import * as exec from "@actions/exec";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import * as tc from "@actions/tool-cache";
import { Arch, LATEST, type InstallationResult } from "../../types";
import {
  resolveVersion,
  parseMajorOrPatch,
  resolveLatestPatchWithAsset,
  verifyAssetExists,
} from "../../resolve_version";
import type { Inputs } from "../../types";
import { verifySha256 } from "../../verify_download";

// Make sure the versions are always in descending order. The first one will be
// used as the default if no version was specified by the user.
//
// LATEST (default) → install via Homebrew (always the freshest, no maintenance).
// Major or patch version → download from official LLVM GitHub releases.
//
// macOS asset naming on GitHub releases:
//   ARM64: LLVM-{patch}-macOS-ARM64.tar.xz  (available for 19–21)
//   X64:   LLVM-{patch}-macOS-X64.tar.xz    (available for 19; verified at runtime)
// No macOS-X64 asset has been published for 22 or 23.
//
// 23+ cannot be added as concrete versions here, for two independent reasons:
//
//   1. The macOS asset is intermittent. 23.1.0, 23.1.6 and 23.1.7 published no
//      macOS binaries at all; 23.1.1–23.1.5 published ARM64 only.
//   2. Even when a macOS tarball is published it carries no flang/flang-new
//      binary. Upstream's release configuration only adds flang to the project
//      list when the build host is not Darwin:
//        if (NOT ${CMAKE_HOST_SYSTEM_NAME} MATCHES "Darwin")
//          list(APPEND DEFAULT_PROJECTS "flang")
//      (clang/cmake/caches/Release.cmake, see llvm/llvm-project#160546). The
//      installer would fail with "Could not find flang binary".
//
// Do not re-add 23+ on the strength of a macOS asset appearing in a release:
// check that the tag's Release.cmake includes flang for Darwin first. On macOS,
// Flang 23 is only available through `version: latest`, which tracks the
// Homebrew formula.
//
// LATEST is listed first so it is the default when no version is specified.
export const SUPPORTED_VERSIONS = {
  [Arch.X64]: [LATEST, "19"],
  [Arch.ARM64]: [LATEST, "21", "20", "19"], // Only on macos-15+ runners
} as const satisfies Record<Arch, readonly string[]>;

// macOS asset suffix per arch in official LLVM GitHub releases.
const MACOS_ASSET_SUFFIX: Record<Arch, string> = {
  [Arch.X64]: "macOS-X64",
  [Arch.ARM64]: "macOS-ARM64",
};

export async function installDarwin(
  inputs: Inputs,
): Promise<InstallationResult> {
  const resolved = resolveVersion(inputs, SUPPORTED_VERSIONS, {
    matchMajorIfPatch: true,
  });

  if (resolved === LATEST) {
    return await installBrew(inputs);
  }

  // User specified a major or full patch version — use GitHub releases.
  const { major, patch: userPatch } = parseMajorOrPatch(resolved);

  let patch: string;
  let expectedSha256: string | undefined;
  if (userPatch !== undefined) {
    patch = userPatch;
    const filename = `LLVM-${patch}-${MACOS_ASSET_SUFFIX[inputs.arch]}.tar.xz`;
    expectedSha256 = await verifyAssetExists(
      "llvm/llvm-project",
      patch,
      filename,
    );
  } else {
    const suffix = MACOS_ASSET_SUFFIX[inputs.arch];
    const resolvedAsset = await resolveLatestPatchWithAsset(
      "llvm/llvm-project",
      major,
      (p: string): string => `LLVM-${p}-${suffix}.tar.xz`,
    );
    patch = resolvedAsset.patch;
    expectedSha256 = resolvedAsset.digest;
  }

  return await installFromGitHub(inputs, major, patch, expectedSha256);
}

// Installs flang via Homebrew. The `flang` formula is unversioned and always
// tracks the latest LLVM release. Any version input that resolved to LATEST
// ends up here.
async function installBrew(inputs: Inputs): Promise<InstallationResult> {
  core.info(`Installing Flang on macOS (${inputs.arch}) via Homebrew...`);
  core.info(
    `Note: the Homebrew flang formula is unversioned — the latest available ` +
      `release will be installed regardless of any version input.`,
  );

  await brewInstallWithRetry("flang");

  const brewPrefix = await getBrewPrefix();
  const flangOptDir = path.posix.join(brewPrefix, "opt", "flang");
  const binDir = path.posix.join(flangOptDir, "bin");

  core.addPath(binDir);

  const flangBin = resolveFlangBinary(binDir);
  core.info(`Using flang binary: ${flangBin}`);

  const llvmBinDir = path.posix.join(brewPrefix, "opt", "llvm", "bin");
  core.exportVariable("FLANG_VERSION", LATEST);

  // libomp.dylib lives in the llvm formula's lib dir, not a standalone formula.
  const libDir = path.posix.join(flangOptDir, "lib");
  const libompDir = path.posix.join(brewPrefix, "opt", "llvm", "lib");
  const existingLibPath = process.env.LIBRARY_PATH ?? "";
  const libPaths = [libDir, libompDir].filter(fs.existsSync).join(":");
  core.exportVariable(
    "LIBRARY_PATH",
    existingLibPath ? `${libPaths}:${existingLibPath}` : libPaths,
  );

  let sdkPath = "";
  try {
    await exec.exec("xcrun", ["--show-sdk-path"], {
      listeners: {
        stdout: (data: Buffer) => {
          sdkPath += data.toString().trim();
        },
      },
    });
    if (sdkPath) core.exportVariable("SDKROOT", sdkPath);
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    core.warning(`Could not determine SDKROOT via xcrun: ${error}`);
  }

  const resolvedVersion = await resolveInstalledVersion(flangBin);
  core.info(
    `Flang ${resolvedVersion} installed successfully on macOS (Homebrew).`,
  );
  const result = {
    version: resolvedVersion,
    fc: flangBin,
    cc: path.posix.join(llvmBinDir, "clang"),
    cxx: path.posix.join(llvmBinDir, "clang++"),
    cacheHit: false,
  };
  return result;
}

// Downloads and installs a specific flang version from official LLVM GitHub
// releases as a .tar.xz archive.
async function installFromGitHub(
  inputs: Inputs,
  major: string,
  patch: string,
  expectedSha256: string | undefined,
): Promise<InstallationResult> {
  const suffix = MACOS_ASSET_SUFFIX[inputs.arch];
  const filename = `LLVM-${patch}-${suffix}.tar.xz`;
  const downloadUrl = `https://github.com/llvm/llvm-project/releases/download/llvmorg-${patch}/${filename}`;

  core.info(
    `Installing Flang ${major} (${patch}) on macOS (${inputs.arch})...`,
  );

  // Key the cache on the full patch version so a new patch release always
  // triggers a fresh download rather than serving a stale cached binary.
  let toolRoot = tc.find("flang-verified", patch, inputs.arch);

  if (!toolRoot) {
    core.info(`Downloading ${filename}...`);
    const downloadPath = await downloadToolWithRetry(
      downloadUrl,
      path.posix.join(os.tmpdir(), filename),
    );
    if (expectedSha256) {
      await verifySha256(downloadPath, expectedSha256);
    }

    core.info("Extracting archive...");
    // The archive has a single top-level directory; strip it so toolRoot is
    // directly the install dir containing bin/, lib/, etc.
    const extractPath = await tc.extractTar(downloadPath, undefined, [
      "xJ",
      "--strip-components=1",
    ]);

    core.info("Caching...");
    toolRoot = await tc.cacheDir(
      extractPath,
      "flang-verified",
      patch,
      inputs.arch,
    );
  } else {
    core.info(
      `Flang ${patch} found in tool cache at ${toolRoot}, skipping download.`,
    );
  }

  const binDir = path.posix.join(toolRoot, "bin");
  core.addPath(binDir);

  const flangBin = resolveFlangBinary(binDir);
  core.info(`Using flang binary: ${flangBin}`);

  // LLVM 17–19 release archives ship only the `flang-new` driver (`flang-new`
  // became the primary `flang` driver in LLVM 20+). Ensure an unversioned
  // `flang` driver exists so `command -v flang` and downstream workflows
  // resolve regardless of the installed LLVM version.
  const flangUnversioned = path.posix.join(binDir, "flang");
  if (
    path.posix.basename(flangBin) !== "flang" &&
    !fs.existsSync(flangUnversioned)
  ) {
    fs.symlinkSync(flangBin, flangUnversioned);
  }

  const libDir = path.posix.join(toolRoot, "lib");
  const existingLibPath = process.env.LIBRARY_PATH ?? "";
  core.exportVariable(
    "LIBRARY_PATH",
    existingLibPath ? `${libDir}:${existingLibPath}` : libDir,
  );

  core.exportVariable("FLANG_VERSION", major);

  let sdkPath = "";
  try {
    await exec.exec("xcrun", ["--show-sdk-path"], {
      listeners: {
        stdout: (data: Buffer) => {
          sdkPath += data.toString().trim();
        },
      },
    });
    if (sdkPath) core.exportVariable("SDKROOT", sdkPath);
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    core.warning(`Could not determine SDKROOT via xcrun: ${error}`);
  }

  const resolvedVersion = await resolveInstalledVersion(flangBin);
  core.info(
    `Flang ${resolvedVersion} installed successfully on macOS (GitHub releases).`,
  );
  const result = {
    version: resolvedVersion,
    fc: flangBin,
    cc: path.posix.join(binDir, "clang"),
    cxx: path.posix.join(binDir, "clang++"),
    cacheHit: false,
  };
  return result;
}

// Probes for the flang binary name in the given bin dir.
// LLVM 20+ uses `flang`; earlier versions used `flang-new`.
function resolveFlangBinary(binDir: string): string {
  for (const name of ["flang", "flang-new"]) {
    const candidate = path.posix.join(binDir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    `Could not find flang binary in ${binDir}. Checked: flang, flang-new.`,
  );
}

// tc.downloadTool's built-in retries are seconds apart; a CDN wobble lasting
// minutes needs an outer loop. Mirrors src/installers/ifx/win32.ts.
async function downloadToolWithRetry(
  url: string,
  destination: string,
  maxAttempts = 3,
): Promise<string> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await tc.downloadTool(url, destination);
    } catch (error) {
      lastError = error;

      fs.rmSync(destination, { force: true });

      if (attempt === maxAttempts) break;

      const delaySeconds = attempt * 20;

      core.info(
        `Download failed (attempt ${attempt.toString()}/${maxAttempts.toString()}), ` +
          `retrying in ${delaySeconds.toString()}s: ${String(error)}`,
      );

      await new Promise((resolve) => setTimeout(resolve, delaySeconds * 1000));
    }
  }

  throw lastError;
}

// Mirrors src/installers/gfortran/darwin.ts's brewInstallWithRetry.
async function brewInstallWithRetry(
  formula: string,
  maxAttempts = 3,
): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const exitCode = await exec.exec(
      "brew",
      ["install", "--skip-post-install", formula],
      {
        ignoreReturnCode: true,
        env: {
          ...process.env,
          HOMEBREW_NO_AUTO_UPDATE: "1",
        },
      },
    );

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

async function getBrewPrefix(): Promise<string> {
  let output = "";
  await exec.exec("brew", ["--prefix"], {
    listeners: {
      stdout: (data: Buffer) => {
        output += data.toString();
      },
    },
  });
  return output.trim();
}

async function resolveInstalledVersion(flangBin: string): Promise<string> {
  let output = "";
  await exec.exec(flangBin, ["--version"], {
    listeners: {
      stdout: (data: Buffer) => {
        output += data.toString();
      },
    },
  });
  return output.trim();
}
