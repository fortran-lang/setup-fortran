import * as exec from "@actions/exec";
import * as fs from "fs";
import * as path from "path";
import { Arch, OS } from "./types";
import { verifySha256 } from "./verify_download";

// Pinned Micromamba release. Unlike Miniforge, the standalone micromamba
// binary needs no base environment: installing it is a single small download.
//
// The binary is fetched from conda-forge instead of the GitHub release assets.
// GitHub release assets are mutable (the 2.10.0-0 binaries were re-uploaded
// under the same URL), while anaconda.org channel files are immutable, so
// these hashes stay valid. The pinned archive contains bin/micromamba
// (Library/bin/micromamba.exe on Windows).
// Conda package version and build, joined as <version>-<build>.
export const MICROMAMBA_VERSION = "2.10.0-0";
const MICROMAMBA_ARCHIVE = `micromamba-${MICROMAMBA_VERSION}.tar.bz2`;

export interface MicromambaInstaller {
  /** Conda channel subdir, e.g. osx-64. */
  subdir: string;
  filename: string;
  /** SHA-256 of the conda archive, not of the extracted binary. */
  sha256: string;
  url: string;
  /** Binary location inside the archive. */
  archiveMember: string;
  /** Components to strip so the member lands at the expected install path. */
  stripComponents: number;
}

const INSTALLERS: Record<
  OS,
  Partial<
    Record<
      Arch,
      {
        subdir: string;
        sha256: string;
        archiveMember: string;
        stripComponents: number;
      }
    >
  >
> = {
  [OS.Linux]: {
    [Arch.X64]: {
      subdir: "linux-64",
      sha256:
        "9a97976244929bbae28fb1fae504e74a3e7e6d1932870e3a03321f01b7fbd07b",
      archiveMember: "bin/micromamba",
      stripComponents: 0,
    },
    [Arch.ARM64]: {
      subdir: "linux-aarch64",
      sha256:
        "890bc4906e6ab17f1b393f0da21547f75e000078e573a156316ec925b92a4a4c",
      archiveMember: "bin/micromamba",
      stripComponents: 0,
    },
  },
  [OS.MacOS]: {
    [Arch.X64]: {
      subdir: "osx-64",
      sha256:
        "17b20c4271d65c030a5c86788f5ca86eb575187209f626edabdb8c6a875c6838",
      archiveMember: "bin/micromamba",
      stripComponents: 0,
    },
    [Arch.ARM64]: {
      subdir: "osx-arm64",
      sha256:
        "acef4eaab19ec2174ad5a449e5aad981ca326270db819502ff096a92fc31caa6",
      archiveMember: "bin/micromamba",
      stripComponents: 0,
    },
  },
  [OS.Windows]: {
    [Arch.X64]: {
      subdir: "win-64",
      sha256:
        "6283f25f8142606d86e81a43c7103b5d4f1d5c2027e3f9d7326eff23b33930d8",
      archiveMember: "Library/bin/micromamba.exe",
      stripComponents: 2,
    },
  },
};

export function micromambaInstaller(os: OS, arch: Arch): MicromambaInstaller {
  const installer = INSTALLERS[os][arch];
  if (!installer) {
    throw new Error(
      `Micromamba ${MICROMAMBA_VERSION} is unavailable for ${os} ${arch}.`,
    );
  }

  return {
    ...installer,
    filename: MICROMAMBA_ARCHIVE,
    url: `https://conda.anaconda.org/conda-forge/${installer.subdir}/${MICROMAMBA_ARCHIVE}`,
  };
}

// Windows' built-in bsdtar (libarchive) on Server 2022 hangs when extracting a
// single member from a bzip2 archive (the pinned micromamba package); Git for
// Windows' GNU tar handles it reliably. Prefer it when present, falling back
// to the PATH `tar` elsewhere and on self-hosted Windows without Git.
function tarExecutable(): string {
  if (process.platform === "win32") {
    const gitTar = path.join(
      process.env.ProgramFiles ?? "C:\\Program Files",
      "Git",
      "usr",
      "bin",
      "tar.exe",
    );
    if (fs.existsSync(gitTar)) return gitTar;
  }
  return "tar";
}

// Downloads, verifies and extracts the pinned Micromamba into installDir.
// Callers keep their own retry loops and logging around this.
export async function installMicromamba(
  installer: MicromambaInstaller,
  installDir: string,
): Promise<void> {
  const archive = path.join(installDir, installer.filename);
  fs.mkdirSync(installDir, { recursive: true });

  try {
    await exec.exec("curl", [
      "-fsSL",
      "--retry",
      "3",
      "--retry-all-errors",
      "--retry-delay",
      "15",
      "-o",
      archive,
      installer.url,
    ]);
    await verifySha256(archive, installer.sha256);

    const extractArgs = ["-xf", installer.filename];
    if (installer.stripComponents > 0) {
      extractArgs.push(
        `--strip-components=${installer.stripComponents.toString()}`,
      );
    }
    extractArgs.push(installer.archiveMember);
    // Run from installDir with a relative archive name: GNU tar on Windows
    // treats a drive-letter path like C:\... as a remote "C:" host.
    await exec.exec(`"${tarExecutable()}"`, extractArgs, { cwd: installDir });
  } finally {
    fs.rmSync(archive, { force: true });
  }
}
