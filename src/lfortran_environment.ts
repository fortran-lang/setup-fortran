import * as core from "@actions/core";
import * as exec from "@actions/exec";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { OS, type Inputs } from "./types";

export interface LFortranEnvironment {
  root: string;
  micromambaInstallDir: string;
  micromambaBinary: string;
  packageCacheDir: string;
  envPrefix: string;
  binDir: string;
  lfortran: string;
}

export function lfortranEnvironment(
  inputs: Inputs,
  version: string,
): LFortranEnvironment {
  const windows = inputs.os === OS.Windows;
  const p = windows ? path.win32 : path.posix;
  const toolRoot =
    process.env.RUNNER_TOOL_CACHE ??
    path.join(os.tmpdir(), "setup-fortran-tool-cache");
  const root = p.join(
    toolRoot,
    "setup-fortran",
    "lfortran",
    inputs.os,
    inputs.arch,
    version,
  );
  const micromambaInstallDir = p.join(root, "micromamba");
  const envPrefix = p.join(root, "env");
  const binDir = windows
    ? p.join(envPrefix, "Library", "bin")
    : p.join(envPrefix, "bin");
  return {
    root,
    micromambaInstallDir,
    micromambaBinary: windows
      ? p.join(micromambaInstallDir, "micromamba.exe")
      : p.join(micromambaInstallDir, "bin", "micromamba"),
    packageCacheDir: p.join(root, "mamba"),
    envPrefix,
    binDir,
    lfortran: p.join(binDir, windows ? "lfortran.exe" : "lfortran"),
  };
}

export async function isReusableLFortranEnvironment(
  environment: LFortranEnvironment,
  version: string,
): Promise<boolean> {
  if (
    !fs.existsSync(environment.micromambaBinary) ||
    !fs.existsSync(environment.lfortran)
  ) {
    return false;
  }

  let output = "";
  try {
    const exitCode = await exec.exec(
      environment.micromambaBinary,
      ["run", "-p", environment.envPrefix, "lfortran", "--version"],
      {
        ignoreReturnCode: true,
        silent: true,
        env: micromambaEnv(environment.packageCacheDir),
        listeners: {
          stdout: (data: Buffer) => {
            output += data.toString();
          },
        },
      },
    );
    return exitCode === 0 && output.includes(version);
  } catch (error) {
    core.info(
      `Could not validate existing LFortran ${version} environment: ${String(error)}`,
    );
    return false;
  }
}

export function resetLFortranEnvironment(
  environment: LFortranEnvironment,
): void {
  if (fs.existsSync(environment.root)) {
    core.info(
      `Removing stale or incomplete LFortran environment at ${environment.root}.`,
    );
    fs.rmSync(environment.root, { recursive: true, force: true });
  }
  fs.mkdirSync(path.dirname(environment.root), { recursive: true });
}

// Make network operations more tolerant of slow/unstable runner networks.
// Micromamba reads the MAMBA_* variables; the default connect/resolve
// timeout is too short on some GitHub-hosted runners (especially macOS),
// causing intermittent "Resolving timed out after 30000 milliseconds"
// failures. Mutating process.env (instead of passing an explicit env to
// exec) keeps the exec call signatures unchanged for callers/tests.
export function applyMicromambaTimeoutEnv(): void {
  process.env.MAMBA_REMOTE_CONNECT_TIMEOUT_SECS ??= "120";
  process.env.MAMBA_REMOTE_MAX_RETRIES ??= "5";
  process.env.MAMBA_REMOTE_BACKOFF_FACTOR ??= "2";
  process.env.MAMBA_NO_LOW_SPEED_LIMIT ??= "1";
}

export function micromambaEnv(rootPrefix: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  env.MAMBA_ROOT_PREFIX = rootPrefix;
  return env;
}

function envPrefixFromArgs(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-p" || args[i] === "--prefix") return args[i + 1];
    const inline = /^--prefix=(.+)$/.exec(args[i]);
    if (inline) return inline[1];
  }
  return undefined;
}

// `micromamba create` fetches channel repodata and downloads packages over the
// network, both of which can fail transiently (read timeouts, 5xx, rate
// limits). Retrying the whole command is safe: micromamba reuses its package
// cache, so a retry only re-fetches what actually failed.
export async function micromambaCreateWithRetry(
  micromambaBin: string,
  args: string[],
  rootPrefix: string,
  maxAttempts = 3,
): Promise<void> {
  const envPrefix = envPrefixFromArgs(args);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const exitCode = await exec.exec(micromambaBin, args, {
      ignoreReturnCode: true,
      env: micromambaEnv(rootPrefix),
    });

    if (exitCode === 0) return;

    if (attempt === maxAttempts) {
      throw new Error(
        `micromamba create failed after ${maxAttempts.toString()} attempts.`,
      );
    }

    // A failed create can leave a partial directory at the prefix without
    // conda-meta. On the next attempt micromamba aborts with "Non-conda
    // folder exists at prefix", so clear it before retrying. A directory that
    // already looks like a conda env is left alone: micromamba can repair it.
    if (
      envPrefix &&
      fs.existsSync(envPrefix) &&
      !fs.existsSync(path.join(envPrefix, "conda-meta"))
    ) {
      core.info(
        `Removing partial non-conda environment at ${envPrefix} before retrying.`,
      );
      fs.rmSync(envPrefix, { recursive: true, force: true });
    }

    const delaySeconds = attempt * 15;
    core.info(
      `micromamba create failed (attempt ${attempt.toString()}/${maxAttempts.toString()}), retrying in ${delaySeconds.toString()}s...`,
    );

    await new Promise((resolve) => setTimeout(resolve, delaySeconds * 1000));
  }
}
