import { Arch, OS } from "./types";

// Pinned Micromamba release. Unlike Miniforge, the standalone micromamba
// binary needs no base environment: installing it is a single small download.
export const MICROMAMBA_VERSION = "2.10.0-0";

export interface MicromambaInstaller {
  filename: string;
  sha256: string;
  url: string;
}

const INSTALLERS: Record<
  OS,
  Partial<Record<Arch, { filename: string; sha256: string }>>
> = {
  [OS.Linux]: {
    [Arch.X64]: {
      filename: "micromamba-linux-64",
      sha256:
        "701f39c06f8e6a670a0e186c8479b9e5c0502a2f0cda6cef65d83bdd2875e8bd",
    },
    [Arch.ARM64]: {
      filename: "micromamba-linux-aarch64",
      sha256:
        "3bb56786e21b9b24024f599fe9185b4a59dc3f9f59937a42311ee583adbbb23c",
    },
  },
  [OS.MacOS]: {
    [Arch.X64]: {
      filename: "micromamba-osx-64",
      sha256:
        "8421462a1ef1df9f7acd114f9e2a24c1332ce4f4e29f44465b4acb44e2755172",
    },
    [Arch.ARM64]: {
      filename: "micromamba-osx-arm64",
      sha256:
        "c547639f5caf742236641c362746abb4a3505774753ecd08fe341643670c4c01",
    },
  },
  [OS.Windows]: {
    [Arch.X64]: {
      filename: "micromamba-win-64.exe",
      sha256:
        "f8b4284bd4eb1134122eaf93b3ea6c7be567e596de5829e1a6f478e34e41974a",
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
    url: `https://github.com/mamba-org/micromamba-releases/releases/download/${MICROMAMBA_VERSION}/${installer.filename}`,
  };
}
