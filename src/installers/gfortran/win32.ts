import * as core from "@actions/core";
import * as exec from "@actions/exec";
import * as fs from "fs";
import * as path from "path";
import * as tc from "@actions/tool-cache";
import {
  Arch,
  ROLLING_RELEASE,
  Msystem,
  type InstallationResult,
  type Inputs,
} from "../../types";
import { resolveWindowsVersion } from "../../resolve_version";
import { msys2PackageAvailable, setupMSYS2 } from "../../setup_msys2";
import { verifySha256 } from "../../verify_download";

// Make sure the versions are in descending order. The first one will be
// used as the default if no version was specified by the user.
const GCC_RELEASES = [
  {
    version: "16",
    url: "https://github.com/brechtsanders/winlibs_mingw/releases/download/16.2.0posix-14.0.0-ucrt-r2/winlibs-x86_64-posix-seh-gcc-16.2.0-mingw-w64ucrt-14.0.0-r2.zip",
    sha256: "d5dbafc4a170e762ca6143151ec918fb9e2c72736fb14cd704abebc6bdd5276a",
  },
  {
    version: "15",
    url: "https://github.com/brechtsanders/winlibs_mingw/releases/download/15.2.0posix-14.0.0-ucrt-r7/winlibs-x86_64-posix-seh-gcc-15.2.0-mingw-w64ucrt-14.0.0-r7.zip",
    sha256: "cb2fbad6162540cdf5e1facdce08d4dac359e8cf64f7f696a99274291763b815",
  },
  {
    version: "14",
    url: "https://github.com/brechtsanders/winlibs_mingw/releases/download/14.3.0posix-12.0.0-ucrt-r1/winlibs-x86_64-posix-seh-gcc-14.3.0-mingw-w64ucrt-12.0.0-r1.zip",
    sha256: "d6e83bf3cfff02ddcb4ccb485a8a162e3852bf09976d0cb9d521f3d0d6855ea3",
  },
  {
    version: "13",
    url: "https://github.com/brechtsanders/winlibs_mingw/releases/download/13.3.0posix-11.0.1-ucrt-r1/winlibs-x86_64-posix-seh-gcc-13.3.0-mingw-w64ucrt-11.0.1-r1.zip",
    sha256: "6c90485da4d9966683a83a1e5f3a0b1084d2a5ba2e57e8b27c0634afe3983776",
  },
  {
    version: "12",
    url: "https://github.com/brechtsanders/winlibs_mingw/releases/download/12.4.0posix-12.0.0-ucrt-r1/winlibs-x86_64-posix-seh-gcc-12.4.0-mingw-w64ucrt-12.0.0-r1.zip",
    sha256: "5f8c427e555c3dc93364b83a107aca914774eda213acf42fe16dcd45bac91ff2",
  },
  {
    version: "11",
    url: "https://github.com/brechtsanders/winlibs_mingw/releases/download/11.5.0posix-12.0.0-ucrt-r1/winlibs-x86_64-posix-seh-gcc-11.5.0-mingw-w64ucrt-12.0.0-r1.zip",
    sha256: "cee970ee45be022e79f5b3409c41e0a37b3bf45f17c00343cb31ae7b2874e501",
  },
  // 8-10 are the last Winlibs x86_64 builds and use the MSVCRT runtime; 11+
  // are UCRT. The zips are self-contained, so the older runtime is not a
  // dependency on the runner image.
  {
    version: "10",
    url: "https://github.com/brechtsanders/winlibs_mingw/releases/download/10.5.0-11.0.1-msvcrt-r2/winlibs-x86_64-posix-seh-gcc-10.5.0-mingw-w64msvcrt-11.0.1-r2.zip",
    sha256: "edc1df26a9e36b5afca366f3358dd87f8cc752eaae46d7ea095a00164a9b3766",
  },
  {
    version: "9",
    url: "https://github.com/brechtsanders/winlibs_mingw/releases/download/9.5.0-10.0.0-msvcrt-r1/winlibs-x86_64-posix-seh-gcc-9.5.0-mingw-w64msvcrt-10.0.0-r1.zip",
    sha256: "069e41d1e882abe7aaabf88a7e47639c4ca65dbeff12bc94bd9a8262cccb07c2",
  },
  {
    version: "8",
    url: "https://github.com/brechtsanders/winlibs_mingw/releases/download/8.5.0-9.0.0-r1/winlibs-x86_64-posix-seh-gcc-8.5.0-mingw-w64-9.0.0-r1.zip",
    sha256: "82d419829ed03f9fb0ee70016c14caffa1ea03ef87e396775d8fe300649c3d6d",
  },
] as const;

export const SUPPORTED_VERSIONS = {
  [Arch.X64]: {
    [Msystem.Native]: GCC_RELEASES.map((r) => r.version),
    [Msystem.UCRT64]: [ROLLING_RELEASE],
    [Msystem.Clang64]: undefined,
    [Msystem.ClangArm64]: undefined,
  },
  [Arch.ARM64]: {
    [Msystem.Native]: undefined,
    [Msystem.UCRT64]: undefined,
    [Msystem.Clang64]: undefined,
    [Msystem.ClangArm64]: undefined,
  },
} as const satisfies Record<
  Arch,
  Record<Msystem, readonly string[] | undefined>
>;

export async function installWin32(
  inputs: Inputs,
): Promise<InstallationResult> {
  const version = resolveWindowsVersion(inputs, SUPPORTED_VERSIONS);

  switch (inputs.msystem) {
    case Msystem.Native:
      return await installNative(inputs, version);
    case Msystem.UCRT64:
      return await installMSYS2(inputs);
    case Msystem.Clang64:
    case Msystem.ClangArm64:
      throw new Error(
        `Clang/LLVM's clang-cl does not include gfortran and is not supported by this installer. ` +
          `Please use the "native" msystem to install a pinned gfortran via Winlibs, or ` +
          `use MSYS2 with msystem "ucrt64" for a rolling-release version of gfortran.`,
      );
  }
}

async function installNative(
  inputs: Inputs,
  version: string,
): Promise<InstallationResult> {
  const release = GCC_RELEASES.find((r) => r.version === version);
  if (!release) {
    throw new Error(`Unsupported GFortran version: ${version}`);
  }
  const downloadUrl = release.url;

  let toolRoot = tc.find(
    `gfortran-verified-${inputs.msystem}`,
    version,
    inputs.arch,
  );

  if (!toolRoot) {
    core.info(`Downloading GFortran ${version} from ${downloadUrl}`);
    const downloadPath = await downloadToolWithRetry(downloadUrl);
    await verifySha256(downloadPath, release.sha256);

    core.info(`Extracting GFortran ${version} from ${downloadPath}...`);
    const extractPath = await tc.extractZip(downloadPath);

    const actualToolDir = path.win32.join(extractPath, "mingw64");

    core.info(`Caching GFortran ${version} in ${actualToolDir}...`);
    toolRoot = await tc.cacheDir(
      actualToolDir,
      `gfortran-verified-${inputs.msystem}`,
      version,
      inputs.arch,
    );
  }

  const binPath = path.win32.join(toolRoot, "bin");
  core.addPath(binPath);

  const gfortranPath = path.win32.join(binPath, "gfortran.exe");
  const gccPath = path.win32.join(binPath, "gcc.exe");
  const gxxPath = path.win32.join(binPath, "g++.exe");

  const resolvedVersion = await resolveInstalledVersion();
  const result = {
    version: resolvedVersion,
    fc: gfortranPath,
    cc: gccPath,
    cxx: gxxPath,
    cacheHit: false,
  };
  return result;
}

async function installMSYS2(inputs: Inputs): Promise<InstallationResult> {
  // gcc-fortran only lists libgomp as an optional dependency (split out in
  // 16.2.0-4); without it -fopenmp fails to link with "cannot find -lgomp".
  // On an image whose package database predates the split there is no libgomp
  // package to install and the older gcc-fortran still bundles the runtime.
  const packages = ["gcc-fortran"];
  if (await msys2PackageAvailable(inputs.msystem, "libgomp")) {
    packages.push("libgomp");
  }

  await setupMSYS2(inputs.msystem, packages);

  const msysBin = path.win32.join("C:\\msys64", inputs.msystem, "bin");
  const gfortranPath = path.win32.join(msysBin, "gfortran.exe");
  const gccPath = path.win32.join(msysBin, "gcc.exe");
  const gxxPath = path.win32.join(msysBin, "g++.exe");

  const resolvedVersion = await resolveInstalledVersion();
  const result = {
    version: resolvedVersion,
    fc: gfortranPath,
    cc: gccPath,
    cxx: gxxPath,
    cacheHit: false,
  };
  return result;
}

async function resolveInstalledVersion(): Promise<string> {
  let stdout = "";
  const tool = "gfortran";

  try {
    await exec.exec(tool, ["-dumpversion"], {
      silent: true,
      listeners: { stdout: (data) => (stdout += data.toString()) },
    });
  } catch (err) {
    throw new Error(`Failed to verify ${tool} installation`, { cause: err });
  }

  return stdout.trim();
}

// tc.downloadTool's built-in retries are seconds apart; a CDN wobble lasting
// minutes needs an outer loop. Mirrors src/installers/ifx/win32.ts.
async function downloadToolWithRetry(
  url: string,
  destination?: string,
  maxAttempts = 3,
): Promise<string> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await tc.downloadTool(url, destination);
    } catch (error) {
      lastError = error;

      if (destination) {
        fs.rmSync(destination, { force: true });
      }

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
