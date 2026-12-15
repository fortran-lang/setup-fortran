import * as core from "@actions/core";
import * as exec from "@actions/exec";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Arch, OS, type InstallationResult } from "../../types";
import { resolveVersion } from "../../resolve_version";
import type { Inputs } from "../../types";
import { micromambaInstaller } from "../../micromamba";
import { verifySha256 } from "../../verify_download";
import {
  applyMicromambaTimeoutEnv,
  micromambaCreateWithRetry,
} from "../../lfortran_environment";

// Make sure the versions are always in descending order. The first one will be
// used as the default if no version was specified by the user.
//
// ARM64 via Homebrew; X64 (Intel) via conda-forge, because Homebrew no
// longer bottles Intel macOS (brew installs would build from source).
export const SUPPORTED_VERSIONS = {
  [Arch.X64]: ["16", "15", "14", "13", "12", "11", "10", "9", "7"],
  [Arch.ARM64]: ["16", "15", "14", "13", "12", "11"],
} as const satisfies Record<Arch, readonly string[]>;

export async function installDarwin(
  inputs: Inputs,
): Promise<InstallationResult> {
  const version = resolveVersion(inputs, SUPPORTED_VERSIONS);
  if (inputs.arch === Arch.X64) {
    return installMicromambaDarwin(version);
  }
  core.info(
    `Installing GFortran ${version} on macOS (${inputs.arch}) via Homebrew...`,
  );

  const formula = `gcc@${version}`;

  let listOutput = "";
  await exec.exec("brew", ["list", "--versions", formula], {
    listeners: {
      stdout: (data: Buffer) => {
        listOutput += data.toString();
      },
    },
    ignoreReturnCode: true,
  });
  const alreadyInstalled = listOutput.trim().length > 0;

  if (alreadyInstalled) {
    core.info(`${formula} is already installed, skipping brew install.`);
  } else {
    await brewInstallWithRetry(formula);
  }

  const brewPrefix = await getBrewPrefix();

  let cellarPrefix = "";
  await exec.exec("brew", ["--prefix", `gcc@${version}`], {
    listeners: {
      stdout: (data: Buffer) => (cellarPrefix += data.toString().trim()),
    },
  });

  let actualLibDir = "";
  await exec.exec(
    "bash",
    [
      "-c",
      `find "${cellarPrefix}/lib/gcc" -name "libgfortran*.dylib" -exec dirname {} \\; | head -n 1`,
    ],
    {
      listeners: {
        stdout: (data: Buffer) => {
          actualLibDir += data.toString().trim();
        },
      },
    },
  );
  if (!actualLibDir) {
    throw new Error(`Could not find libgfortran in ${cellarPrefix}.`);
  }

  const existingLibraryPath = process.env.LIBRARY_PATH ?? "";

  const binDir = path.posix.join(brewPrefix, "bin");
  const gfortranBinary = path.posix.join(binDir, `gfortran-${version}`);
  const existingDyldPath = process.env.DYLD_FALLBACK_LIBRARY_PATH ?? "";
  core.exportVariable(
    "DYLD_FALLBACK_LIBRARY_PATH",
    existingDyldPath ? `${actualLibDir}:${existingDyldPath}` : actualLibDir,
  );

  await exportSdkEnvironment(existingLibraryPath);

  const gccBinary = path.posix.join(binDir, `gcc-${version}`);
  const gxxBinary = path.posix.join(binDir, `g++-${version}`);

  // Homebrew's versioned `gcc@<version>` formulae only expose versioned
  // driver names (e.g. `gfortran-14`, `gcc-14`, `g++-14`). Unlike the
  // unversioned `gcc` formula, they do not create `gfortran`/`gcc`/`g++`
  // symlinks in the Homebrew prefix, so the unversioned drivers are not
  // discoverable on PATH. Several downstream workflows invoke the
  // unversioned driver names directly (e.g. `command -v gfortran`), so we
  // create unversioned symlinks pointing to the requested version. This
  // mirrors the behavior of the shell-based action (install_gcc_brew).
  for (const driver of ["gfortran", "gcc", "g++"] as const) {
    const versionedBinary = path.posix.join(binDir, `${driver}-${version}`);
    const unversionedBinary = path.posix.join(binDir, driver);
    await exec.exec("ln", ["-sf", versionedBinary, unversionedBinary]);
  }

  const resolvedVersion = await resolveInstalledVersion(gfortranBinary);
  core.info(`GFortran ${resolvedVersion} installed successfully on Darwin.`);
  const result = {
    version: resolvedVersion,
    fc: gfortranBinary,
    cc: gccBinary,
    cxx: gxxBinary,
    cacheHit: false,
  };
  return result;
}

// Help ld find -lSystem on newer macOS versions
async function exportSdkEnvironment(
  existingLibraryPath: string,
): Promise<void> {
  let sdkPath = "";
  try {
    await exec.exec("xcrun", ["--show-sdk-path"], {
      listeners: {
        stdout: (data: Buffer) => (sdkPath += data.toString().trim()),
      },
    });
    if (sdkPath) {
      core.exportVariable("SDKROOT", sdkPath);
      core.exportVariable(
        "LIBRARY_PATH",
        [`${sdkPath}/usr/lib`, existingLibraryPath].filter(Boolean).join(":"),
      );
    }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    core.warning(`Could not determine SDKROOT path via xcrun. Err: ${error}`);
  }
}

interface MicromambaEnvironment {
  root: string;
  micromambaInstallDir: string;
  micromambaBinary: string;
  envPrefix: string;
  binDir: string;
  libDir: string;
}

function micromambaEnvironment(version: string): MicromambaEnvironment {
  const toolRoot =
    process.env.RUNNER_TOOL_CACHE ??
    path.posix.join(os.tmpdir(), "setup-fortran-tool-cache");
  const root = path.posix.join(
    toolRoot,
    "setup-fortran",
    "gfortran",
    "darwin",
    Arch.X64,
    version,
  );
  const micromambaInstallDir = path.posix.join(root, "micromamba");
  const envPrefix = path.posix.join(root, "env");
  return {
    root,
    micromambaInstallDir,
    micromambaBinary: path.posix.join(
      micromambaInstallDir,
      "bin",
      "micromamba",
    ),
    envPrefix,
    binDir: path.posix.join(envPrefix, "bin"),
    libDir: path.posix.join(envPrefix, "lib"),
  };
}

function findClangPlusPlus(binDir: string): string | undefined {
  if (fs.existsSync(path.posix.join(binDir, "clang++"))) return "clang++";
  if (!fs.existsSync(binDir)) return undefined;
  return fs.readdirSync(binDir).find((name) => /^clang\+\+-\d+$/.test(name));
}

async function isUsableEnvironment(
  environment: MicromambaEnvironment,
  fc: string,
  version: string,
): Promise<boolean> {
  const { binDir } = environment;
  if (
    !fs.existsSync(environment.micromambaBinary) ||
    !fs.existsSync(fc) ||
    !fs.existsSync(path.posix.join(binDir, "clang")) ||
    findClangPlusPlus(binDir) === undefined
  ) {
    return false;
  }
  let output = "";
  try {
    const exitCode = await exec.exec(fc, ["--version"], {
      ignoreReturnCode: true,
      silent: true,
      listeners: { stdout: (data: Buffer) => (output += data.toString()) },
    });
    if (exitCode !== 0) return false;
  } catch {
    return false;
  }
  // The env path is version-keyed, but a stale or hand-populated tool cache
  // must not make us reuse a compiler of the wrong major.
  return new RegExp(`\\b${version}\\.\\d`).test(output);
}

async function installMicromambaDarwin(
  version: string,
): Promise<InstallationResult> {
  core.info(
    `Installing GFortran ${version} on macOS (${Arch.X64}) via conda-forge...`,
  );
  const environment = micromambaEnvironment(version);
  const { binDir } = environment;
  const fc = path.posix.join(binDir, "gfortran");

  if (await isUsableEnvironment(environment, fc, version)) {
    core.info(`Reusing GFortran ${version} from ${environment.envPrefix}.`);
  } else {
    applyMicromambaTimeoutEnv();
    const micromamba = micromambaInstaller(OS.MacOS, Arch.X64);
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (fs.existsSync(environment.root)) {
        fs.rmSync(environment.root, { recursive: true, force: true });
      }
      try {
        core.info(
          `Downloading pinned Micromamba from ${micromamba.url} (attempt ${attempt.toString()}/3)...`,
        );
        fs.mkdirSync(path.dirname(environment.micromambaBinary), {
          recursive: true,
        });
        await exec.exec("curl", [
          "-fsSL",
          "--retry",
          "3",
          "--retry-all-errors",
          "--retry-delay",
          "15",
          "-o",
          environment.micromambaBinary,
          micromamba.url,
        ]);
        await verifySha256(environment.micromambaBinary, micromamba.sha256);
        await exec.exec("chmod", ["+x", environment.micromambaBinary]);
        break;
      } catch (error) {
        if (attempt === 3) throw error;
        const delaySeconds = attempt * 15;
        core.info(
          `Micromamba install failed (attempt ${attempt.toString()}/3): ${String(error)}. Retrying in ${delaySeconds.toString()}s...`,
        );
        await new Promise((resolve) =>
          setTimeout(resolve, delaySeconds * 1000),
        );
      }
    }
    await micromambaCreateWithRetry(
      environment.micromambaBinary,
      [
        "create",
        "-y",
        "-p",
        environment.envPrefix,
        "-c",
        "conda-forge",
        "--override-channels",
        "--strict-channel-priority",
        "--no-rc",
        `gfortran=${version}`,
      ],
      path.posix.join(environment.root, "mamba"),
    );
  }

  if (!fs.existsSync(fc)) {
    throw new Error(`gfortran binary not found at expected path: ${fc}`);
  }
  const cc = path.posix.join(binDir, "clang");
  if (!fs.existsSync(cc)) {
    throw new Error(`C companion not found in ${binDir} (expected clang).`);
  }
  const clangPlusPlusName = findClangPlusPlus(binDir);
  if (!clangPlusPlusName) {
    throw new Error(`C++ companion not found in ${binDir} (expected clang++).`);
  }
  const cxx = path.posix.join(binDir, "clang++");
  if (clangPlusPlusName !== "clang++") {
    fs.symlinkSync(path.posix.join(binDir, clangPlusPlusName), cxx);
  }

  core.addPath(binDir);
  const existingDyldPath = process.env.DYLD_FALLBACK_LIBRARY_PATH ?? "";
  core.exportVariable(
    "DYLD_FALLBACK_LIBRARY_PATH",
    existingDyldPath
      ? `${environment.libDir}:${existingDyldPath}`
      : environment.libDir,
  );
  await exportSdkEnvironment(process.env.LIBRARY_PATH ?? "");

  const resolvedVersion = await resolveInstalledVersion(fc);
  core.info(`GFortran ${resolvedVersion} installed successfully on Darwin.`);
  return { version: resolvedVersion, fc, cc, cxx, cacheHit: false };
}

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
    listeners: { stdout: (data: Buffer) => (output += data.toString()) },
  });
  return output.trim();
}

async function resolveInstalledVersion(binary: string): Promise<string> {
  let output = "";
  await exec.exec(binary, ["--version"], {
    listeners: {
      stdout: (data: Buffer) => {
        output += data.toString();
      },
    },
  });
  return output.trim();
}
