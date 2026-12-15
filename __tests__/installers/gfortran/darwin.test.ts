import * as core from "@actions/core";
import * as exec from "@actions/exec";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { installDarwin } from "../../../src/installers/gfortran/darwin";
import { Arch, Compiler, OS, Msystem, type Inputs } from "../../../src/types";

jest.mock("@actions/core");
jest.mock("@actions/exec");
jest.mock("../../../src/verify_download");
jest.mock("fs", () => ({
  ...jest.requireActual("fs"),
  existsSync: jest.fn(),
  readdirSync: jest.fn(),
  rmSync: jest.fn(),
  symlinkSync: jest.fn(),
}));

describe("installDarwin (gfortran)", () => {
  const mockedExec = exec.exec as jest.MockedFunction<typeof exec.exec>;
  const mockedExportVariable = core.exportVariable as jest.MockedFunction<
    typeof core.exportVariable
  >;

  const mockedFs = fs as jest.Mocked<typeof fs>;
  const originalToolCache = process.env.RUNNER_TOOL_CACHE;
  const originalRunnerTemp = process.env.RUNNER_TEMP;
  let testRoot: string;

  // ARM64 exercises the Homebrew path; X64 (Intel) uses conda-forge.
  const baseInputs: Inputs = {
    compiler: Compiler.GFortran,
    version: "14",
    os: OS.MacOS,
    osVersion: "13",
    arch: Arch.ARM64,
    cleanupDisk: false,
    updateEnvironment: true,
    cache: true,
    msystem: Msystem.Native,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "setup-fortran-test-"));
    process.env.RUNNER_TOOL_CACHE = testRoot;
    process.env.RUNNER_TEMP = testRoot;
    mockedFs.existsSync.mockImplementation(() => false);
    mockedExec.mockImplementation(async (commandLine, args, options) => {
      if (commandLine.endsWith("/bin/gfortran") && args?.[0] === "--version") {
        // The env path is version-keyed; report the major it was created for.
        const major = /\/(\d+)\/env\/bin\/gfortran$/.exec(commandLine)?.[1];
        const version = major ?? "14";
        options?.listeners?.stdout?.(
          Buffer.from(`GNU Fortran (GCC) ${version}.4.0`),
        );
      }
      if (commandLine.includes("gfortran-14") && args?.[0] === "--version") {
        if (options?.listeners?.stdout) {
          options.listeners.stdout(
            Buffer.from("GNU Fortran (Homebrew GCC 14.1.0) 14.1.0"),
          );
        }
      }
      if (commandLine === "brew" && args?.[0] === "list") {
        return 1; // Not installed
      }
      if (commandLine === "brew" && args?.[0] === "--prefix") {
        if (options?.listeners?.stdout) {
          options.listeners.stdout(Buffer.from("/usr/local"));
        }
      }
      if (commandLine === "xcrun" && args?.[0] === "--show-sdk-path") {
        if (options?.listeners?.stdout) {
          options.listeners.stdout(Buffer.from("/path/to/SDK"));
        }
      }
      if (commandLine === "bash" && args?.[0] === "-c") {
        options?.listeners?.stdout?.(
          Buffer.from("/usr/local/Cellar/gcc@14/14.1.0/lib/gcc/14"),
        );
      }
      return 0;
    });
  });

  afterEach(() => {
    // rmSync is mocked for the tests; clean the real directory explicitly.
    (jest.requireActual("fs") as typeof fs).rmSync(testRoot, {
      recursive: true,
      force: true,
    });
    if (originalToolCache === undefined) {
      delete process.env.RUNNER_TOOL_CACHE;
    } else {
      process.env.RUNNER_TOOL_CACHE = originalToolCache;
    }
    if (originalRunnerTemp === undefined) {
      delete process.env.RUNNER_TEMP;
    } else {
      process.env.RUNNER_TEMP = originalRunnerTemp;
    }
  });

  it("installs gcc via Homebrew if missing", async () => {
    await installDarwin(baseInputs);

    expect(mockedExec).toHaveBeenCalledWith(
      "brew",
      ["install", "--skip-post-install", "gcc@14"],
      expect.objectContaining({
        ignoreReturnCode: true,
        env: expect.objectContaining({ HOMEBREW_NO_AUTO_UPDATE: "1" }),
      }),
    );
    // Versioned Homebrew formulae don't create unversioned drivers; the
    // action must symlink gfortran/gcc/g++ -> <version> for downstream use.
    expect(mockedExec).toHaveBeenCalledWith("ln", [
      "-sf",
      "/usr/local/bin/gfortran-14",
      "/usr/local/bin/gfortran",
    ]);
    expect(mockedExec).toHaveBeenCalledWith("ln", [
      "-sf",
      "/usr/local/bin/gcc-14",
      "/usr/local/bin/gcc",
    ]);
    expect(mockedExec).toHaveBeenCalledWith("ln", [
      "-sf",
      "/usr/local/bin/g++-14",
      "/usr/local/bin/g++",
    ]);
    expect(mockedExec).not.toHaveBeenCalledWith("bash", [
      "-c",
      expect.stringContaining("/usr/local/lib"),
    ]);
  });

  it("skips install if already present", async () => {
    mockedExec.mockImplementation(async (commandLine, args, options) => {
      if (commandLine === "brew" && args?.[0] === "list") {
        if (options?.listeners?.stdout) {
          options.listeners.stdout(Buffer.from("14.1.0"));
        }
        return 0;
      }
      if (commandLine === "brew" && args?.[0] === "--prefix") {
        if (options?.listeners?.stdout) {
          options.listeners.stdout(Buffer.from("/usr/local"));
        }
      }
      if (commandLine === "bash" && args?.[0] === "-c") {
        options?.listeners?.stdout?.(
          Buffer.from("/usr/local/Cellar/gcc@14/14.1.0/lib/gcc/14"),
        );
      }
      if (commandLine.includes("gfortran-14") && args?.[0] === "--version") {
        options?.listeners?.stdout?.(
          Buffer.from("GNU Fortran (Homebrew GCC 14.1.0) 14.1.0"),
        );
      }
      return 0;
    });

    await installDarwin(baseInputs);
    expect(mockedExec).not.toHaveBeenCalledWith("brew", ["install", "gcc@14"]);
  });

  it("exports environment variables and SDKROOT", async () => {
    await installDarwin(baseInputs);

    expect(mockedExportVariable).toHaveBeenCalledWith(
      "SDKROOT",
      "/path/to/SDK",
    );
    expect(mockedExportVariable).toHaveBeenCalledWith(
      "DYLD_FALLBACK_LIBRARY_PATH",
      expect.stringContaining("/lib/gcc/14"),
    );
    expect(mockedExportVariable).toHaveBeenCalledWith(
      "LIBRARY_PATH",
      "/path/to/SDK/usr/lib",
    );
  });

  it("resolves and returns the installed version", async () => {
    const result = await installDarwin(baseInputs);
    expect(result).toMatchObject({
      fc: expect.stringContaining("gfortran-14"),
      cc: expect.stringContaining("gcc-14"),
      cxx: expect.stringContaining("g++-14"),
    });
    expect(result.version).toContain("14.1.0");
  });

  it("installs via conda-forge on X64 (Intel) with clang companions (<=14 layout)", async () => {
    mockedFs.existsSync.mockImplementation((p) => {
      const s = String(p);
      // No conda yet (fresh install), no plain clang++.
      return !(s.endsWith("bin/conda") || s.endsWith("/clang++"));
    });
    mockedFs.readdirSync.mockImplementation(
      () =>
        ["gfortran", "clang", "clang++-23"] as unknown as ReturnType<
          typeof fs.readdirSync
        >,
    );

    const result = await installDarwin({
      ...baseInputs,
      arch: Arch.X64,
    });

    expect(mockedExec).toHaveBeenCalledWith(
      expect.stringContaining("bin/conda"),
      expect.arrayContaining([
        "create",
        "-c",
        "conda-forge",
        "--override-channels",
        "--strict-channel-priority",
        "gfortran=14",
      ]),
      expect.objectContaining({ ignoreReturnCode: true }),
    );
    expect(mockedExec).not.toHaveBeenCalledWith(
      "brew",
      ["install", "--skip-post-install", "gcc@14"],
      expect.anything(),
    );
    expect(mockedFs.symlinkSync).toHaveBeenCalledWith(
      expect.stringContaining("clang++-23"),
      expect.stringContaining("/bin/clang++"),
    );
    expect(result).toMatchObject({
      fc: expect.stringContaining("/bin/gfortran"),
      cc: expect.stringContaining("/bin/clang"),
      cxx: expect.stringContaining("/bin/clang++"),
    });
    expect(result.version).toContain("14.4.0");
    expect(core.addPath).toHaveBeenCalledWith(expect.stringContaining("/bin"));
  });

  it("reuses an existing conda env on X64 (Intel) with clang companions (15+ layout)", async () => {
    mockedFs.existsSync.mockImplementation(() => true);

    const result = await installDarwin({
      ...baseInputs,
      arch: Arch.X64,
      version: "15",
    });

    expect(mockedExec).not.toHaveBeenCalledWith(
      "curl",
      expect.anything(),
      expect.anything(),
    );
    expect(mockedExec).not.toHaveBeenCalledWith(
      expect.stringContaining("bin/conda"),
      expect.arrayContaining(["create", expect.anything()]),
      expect.anything(),
    );
    expect(mockedFs.symlinkSync).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      fc: expect.stringContaining("/bin/gfortran"),
      cc: expect.stringContaining("/bin/clang"),
      cxx: expect.stringContaining("/bin/clang++"),
    });
  });

  it("reinstalls when the cached conda env reports a different major", async () => {
    mockedFs.existsSync.mockImplementation(() => true);
    mockedExec.mockImplementation(async (commandLine, args, options) => {
      if (commandLine.endsWith("/bin/gfortran") && args?.[0] === "--version") {
        options?.listeners?.stdout?.(Buffer.from("GNU Fortran (GCC) 13.4.0"));
      }
      if (commandLine === "xcrun" && args?.[0] === "--show-sdk-path") {
        options?.listeners?.stdout?.(Buffer.from("/path/to/SDK"));
      }
      return 0;
    });

    await installDarwin({
      ...baseInputs,
      arch: Arch.X64,
      version: "15",
    });

    expect(mockedExec).toHaveBeenCalledWith(
      expect.stringContaining("bin/conda"),
      expect.arrayContaining(["create", "gfortran=15"]),
      expect.objectContaining({ ignoreReturnCode: true }),
    );
  });

  it("fails when the conda env has no C++ companion", async () => {
    mockedFs.existsSync.mockImplementation(
      (p) => !String(p).endsWith("/clang++"),
    );
    mockedFs.readdirSync.mockImplementation(
      () =>
        ["gfortran", "clang"] as unknown as ReturnType<typeof fs.readdirSync>,
    );

    await expect(
      installDarwin({ ...baseInputs, arch: Arch.X64 }),
    ).rejects.toThrow(/C\+\+ companion not found/);
  });

  it("wipes the environment root before retrying a failed Miniforge install", async () => {
    jest.useFakeTimers();
    try {
      mockedFs.existsSync.mockImplementation(
        (p) => !String(p).endsWith("/clang++"),
      );
      mockedFs.readdirSync
        .mockImplementationOnce(
          () => [] as unknown as ReturnType<typeof fs.readdirSync>,
        )
        .mockImplementation(
          () =>
            ["gfortran", "clang", "clang++-23"] as unknown as ReturnType<
              typeof fs.readdirSync
            >,
        );

      let installerAttempts = 0;
      mockedExec.mockImplementation(async (commandLine, args, options) => {
        if (
          commandLine === "bash" &&
          String(args?.[0]).endsWith("miniforge.sh")
        ) {
          installerAttempts++;
          if (installerAttempts === 1) throw new Error("network interrupted");
        }
        if (
          commandLine.endsWith("/bin/gfortran") &&
          args?.[0] === "--version"
        ) {
          options?.listeners?.stdout?.(Buffer.from("GNU Fortran (GCC) 14.4.0"));
        }
        if (commandLine === "xcrun" && args?.[0] === "--show-sdk-path") {
          options?.listeners?.stdout?.(Buffer.from("/path/to/SDK"));
        }
        return 0;
      });

      const installation = installDarwin({ ...baseInputs, arch: Arch.X64 });
      await jest.advanceTimersByTimeAsync(15_000);
      await installation;

      expect(installerAttempts).toBe(2);
      expect(mockedFs.rmSync).toHaveBeenCalledWith(
        expect.stringContaining(
          path.posix.join("gfortran", "darwin", Arch.X64, "14"),
        ),
        { recursive: true, force: true },
      );
    } finally {
      jest.useRealTimers();
    }
  });
});
