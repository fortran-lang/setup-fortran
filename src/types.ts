export const Compiler = {
  GFortran: "gfortran",
  IFX: "ifx",
  IFort: "ifort",
  NVFortran: "nvfortran",
  NVFortranNg: "nvfortran-ng",
  AOCC: "aocc",
  Flang: "flang",
  LFortran: "lfortran",
  ArmFlang: "armflang",
} as const;
export type Compiler = (typeof Compiler)[keyof typeof Compiler];

export const OS = {
  Linux: "linux",
  MacOS: "darwin",
  Windows: "win32",
} as const;
export type OS = (typeof OS)[keyof typeof OS];

export const Arch = {
  X64: "x64",
  ARM64: "arm64",
} as const;
export type Arch = (typeof Arch)[keyof typeof Arch];

export const Msystem = {
  Native: "native",
  UCRT64: "ucrt64",
  Clang64: "clang64",
  ClangArm64: "clangarm64",
} as const;
export type Msystem = (typeof Msystem)[keyof typeof Msystem];

export const CleanupDisk = {
  Never: "false",
  Always: "true",
  Auto: "auto",
} as const;
export type CleanupDisk = (typeof CleanupDisk)[keyof typeof CleanupDisk];

export interface Inputs {
  compiler: Compiler;
  version: string;
  os: OS;
  osVersion: string;
  arch: Arch;
  msystem: Msystem;
  cleanupDisk: CleanupDisk;
  updateEnvironment: boolean;
  cache: boolean;
}

// Input sentinel: the user did not pin a version (or wrote "latest"). It
// resolves to the first entry of the platform's supported-version list.
export const LATEST = "latest" as const;

// Table marker: the source is a rolling release (Homebrew, pacman, MSYS2), so
// there is no version to pin. Only valid as the first entry of a list.
export const ROLLING_RELEASE = "rolling-release" as const;
export type RollingRelease = typeof ROLLING_RELEASE;

export interface InstallationResult {
  version: string;
  fc: string;
  cc: string;
  cxx: string;
  cacheHit: boolean;
}
