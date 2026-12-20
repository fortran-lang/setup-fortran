import * as core from "@actions/core";
import * as exec from "@actions/exec";
import * as cache from "@actions/cache";
import fs from "fs";
import os from "os";
import * as path from "path";
import {
  installDebian,
  installDebianNg,
} from "../../../src/installers/nvfortran/debian";
import { Arch, Compiler, OS, Msystem, type Inputs } from "../../../src/types";

jest.mock("@actions/core");
jest.mock("@actions/exec");
jest.mock("@actions/cache");
jest.mock("../../../src/verify_download");

describe("installDebian nvfortran", () => {
  const mockedExec = exec.exec as jest.MockedFunction<typeof exec.exec>;
  const mockedGetExecOutput = exec.getExecOutput as jest.MockedFunction<
    typeof exec.getExecOutput
  >;
  const mockedCache = cache as jest.Mocked<typeof cache>;
  const mockedExportVariable = core.exportVariable as jest.MockedFunction<
    typeof core.exportVariable
  >;

  const baseInputs: Inputs = {
    compiler: Compiler.NVFortran,
    version: "24.1",
    os: OS.Linux,
    osVersion: "22.04",
    arch: Arch.X64,
    cleanupDisk: "false",
    updateEnvironment: true,
    cache: true,
    msystem: Msystem.Native,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockedCache.restoreCache.mockResolvedValue(undefined);
    mockedExec.mockImplementation(async (commandLine, args, options) => {
      if (commandLine === "nvfortran" && args?.[0] === "--version") {
        options?.listeners?.stdout?.(Buffer.from("nvfortran 24.1-0"));
      }
      return 0;
    });
    (exec.getExecOutput as jest.Mock).mockResolvedValue({
      stdout: "install ok installed install ok installed",
      exitCode: 0,
    });
  });

  describe("cleanup-disk", () => {
    const mockDisk = (availGb: number): void => {
      mockedExec.mockImplementation(async (commandLine, args, options) => {
        if (commandLine === "nvfortran" && args?.[0] === "--version") {
          options?.listeners?.stdout?.(Buffer.from("nvfortran 24.1-0"));
        }
        if (commandLine === "df") {
          options?.listeners?.stdout?.(
            Buffer.from(`Avail\n${availGb.toString()}G\n`),
          );
        }
        return 0;
      });
    };

    const cleaned = (): boolean =>
      mockedExec.mock.calls.some(
        ([commandLine, args]) =>
          commandLine === "sudo" &&
          args?.[0] === "docker" &&
          args[1] === "image" &&
          args[2] === "prune",
      );

    it("does nothing when false", async () => {
      mockDisk(1);
      await installDebian({ ...baseInputs, cleanupDisk: "false" });
      expect(cleaned()).toBe(false);
      expect(mockedExec.mock.calls.some(([cmd]) => cmd === "df")).toBe(false);
    });

    it("always cleans when true, even with plenty of space", async () => {
      mockDisk(100);
      await installDebian({ ...baseInputs, cleanupDisk: "true" });
      expect(cleaned()).toBe(true);
    });

    it("auto skips cleanup when space is ample", async () => {
      mockDisk(100);
      await installDebian({ ...baseInputs, cleanupDisk: "auto" });
      expect(cleaned()).toBe(false);
    });

    it("auto cleans when space is low", async () => {
      mockDisk(10);
      await installDebian({ ...baseInputs, cleanupDisk: "auto" });
      expect(cleaned()).toBe(true);
    });
  });

  it("installs legacy ncurses via direct download when needed", async () => {
    // Version <= 24.3 triggers ncurses check
    const inputs = { ...baseInputs, version: "24.3" };

    // Simulate ncurses not installed
    (exec.getExecOutput as jest.Mock).mockResolvedValue({
      stdout: "",
      exitCode: 0,
    });

    mockedExec.mockImplementation(async (commandLine, args, options) => {
      if (commandLine === "nvfortran" && args?.[0] === "--version") {
        options?.listeners?.stdout?.(Buffer.from("nvfortran 24.1-0"));
      }
      return 0;
    });

    await installDebian(inputs);

    // Should download each pinned .deb from the Ubuntu archive pool
    expect(mockedExec).toHaveBeenCalledWith(
      "curl",
      expect.arrayContaining([
        "https://security.ubuntu.com/ubuntu/pool/universe/n/ncurses/libtinfo5_6.3-2_amd64.deb",
      ]),
    );
    expect(mockedExec).toHaveBeenCalledWith(
      "curl",
      expect.arrayContaining([
        "https://security.ubuntu.com/ubuntu/pool/universe/n/ncurses/libncursesw5_6.3-2_amd64.deb",
      ]),
    );
    // Should install each .deb via dpkg
    expect(mockedExec).toHaveBeenCalledWith(
      "sudo",
      expect.arrayContaining([
        "dpkg",
        "-i",
        expect.stringContaining("libtinfo5"),
      ]),
    );
    expect(mockedExec).toHaveBeenCalledWith(
      "sudo",
      expect.arrayContaining([
        "dpkg",
        "-i",
        expect.stringContaining("libncursesw5"),
      ]),
    );
  });

  it("downloads the arm64 ncurses debs from ports.ubuntu.com", async () => {
    const inputs = {
      ...baseInputs,
      version: "24.3",
      arch: Arch.ARM64,
    };

    // Simulate ncurses not installed
    (exec.getExecOutput as jest.Mock).mockResolvedValue({
      stdout: "",
      exitCode: 0,
    });

    await installDebian(inputs);

    expect(mockedExec).toHaveBeenCalledWith(
      "curl",
      expect.arrayContaining([
        "https://ports.ubuntu.com/ubuntu-ports/pool/universe/n/ncurses/libtinfo5_6.3-2_arm64.deb",
      ]),
    );
    expect(mockedExec).toHaveBeenCalledWith(
      "curl",
      expect.arrayContaining([
        "https://ports.ubuntu.com/ubuntu-ports/pool/universe/n/ncurses/libncursesw5_6.3-2_arm64.deb",
      ]),
    );
  });

  it("skips ncurses install if already present", async () => {
    const inputs = { ...baseInputs, version: "24.3" };

    // Already installed
    (exec.getExecOutput as jest.Mock).mockResolvedValue({
      stdout: "install ok installed install ok installed",
      exitCode: 0,
    });

    await installDebian(inputs);

    // Should not download any .deb
    expect(mockedExec).not.toHaveBeenCalledWith(
      "curl",
      expect.arrayContaining(["-o"]),
      expect.anything(),
    );
  });

  it("skips ncurses install for newer nvhpc versions", async () => {
    // Version > 24.3
    const inputs = { ...baseInputs, version: "25.1" };

    await installDebian(inputs);

    // Should not download any .deb
    expect(mockedExec).not.toHaveBeenCalledWith(
      "curl",
      expect.arrayContaining(["-o"]),
      expect.anything(),
    );
  });

  it("exports compiler variables and returns the installation result", async () => {
    const result = await installDebian(baseInputs);

    expect(result).toEqual({
      version: "nvfortran 24.1-0",
      fc: "nvfortran",
      cc: "nvc",
      cxx: "nvc++",
      cacheHit: false,
    });
  });

  it("reinstalls and reports no cache hit when the restored install is incomplete", async () => {
    mockedCache.restoreCache.mockResolvedValue("hit");

    const result = await installDebian(baseInputs);

    expect(mockedExec).toHaveBeenCalledWith("sudo", [
      "rm",
      "-rf",
      "/opt/nvidia/hpc_sdk/Linux_x86_64/24.1",
    ]);
    // dpkg still registers the package after the files were deleted, so the
    // fallback install must be forced.
    expect(mockedExec).toHaveBeenCalledWith(
      "sudo",
      expect.arrayContaining(["--reinstall", "nvhpc-24-1"]),
    );
    expect(result.cacheHit).toBe(false);
  });

  it("removes a leftover installation that fails validation", async () => {
    const existsSpy = jest.spyOn(fs, "existsSync").mockReturnValue(true);
    mockedExec.mockImplementation(async (commandLine, args) => {
      if (commandLine === "bash" && args?.[0] === "-c") return 1;
      return 0;
    });

    try {
      await installDebian(baseInputs);

      expect(mockedExec).toHaveBeenCalledWith("sudo", [
        "rm",
        "-rf",
        "/opt/nvidia/hpc_sdk/Linux_x86_64/24.1",
      ]);
    } finally {
      existsSpy.mockRestore();
    }
  });

  it("keeps a leftover installation that passes validation", async () => {
    const existsSpy = jest.spyOn(fs, "existsSync").mockReturnValue(true);

    try {
      await installDebian(baseInputs);

      expect(mockedExec).not.toHaveBeenCalledWith("sudo", [
        "rm",
        "-rf",
        "/opt/nvidia/hpc_sdk/Linux_x86_64/24.1",
      ]);
    } finally {
      existsSpy.mockRestore();
    }
  });

  it("makes the restore target writable by the runner", async () => {
    // os.userInfo() reports uid/gid -1 on Windows, where this Linux-only
    // installer never runs; pin the values so the assertion is portable.
    const userInfoSpy = jest.spyOn(os, "userInfo").mockReturnValue({
      uid: 1000,
      gid: 1000,
      username: "runner",
      homedir: "/home/runner",
      shell: "/bin/bash",
    });

    try {
      await installDebian(baseInputs);

      expect(mockedExec).toHaveBeenCalledWith("sudo", [
        "mkdir",
        "-p",
        "/opt/nvidia/hpc_sdk/Linux_x86_64/24.1",
      ]);
      expect(mockedExec).toHaveBeenCalledWith("sudo", [
        "chown",
        "-R",
        "1000:1000",
        "/opt/nvidia/hpc_sdk/Linux_x86_64/24.1",
      ]);
    } finally {
      userInfoSpy.mockRestore();
    }
  });

  it("reports a cache hit when the restored compiler subtree passes the probe", async () => {
    mockedCache.restoreCache.mockResolvedValue(
      "nvhpc-compilers-validated-v2-24.1-x64-22.04",
    );
    const existsSpy = jest.spyOn(fs, "existsSync").mockReturnValue(true);

    try {
      const result = await installDebian(baseInputs);

      expect(result.cacheHit).toBe(true);
      expect(mockedExec).toHaveBeenCalledWith(
        "bash",
        ["-c", expect.stringContaining("-mp ")],
        expect.anything(),
      );
      expect(mockedExec).not.toHaveBeenCalledWith("sudo", [
        "rm",
        "-rf",
        "/opt/nvidia/hpc_sdk/Linux_x86_64/24.1",
      ]);
    } finally {
      existsSpy.mockRestore();
    }
  });

  it("skips restore and save when caching is disabled", async () => {
    const result = await installDebian({ ...baseInputs, cache: false });

    expect(mockedCache.restoreCache).not.toHaveBeenCalled();
    expect(mockedCache.saveCache).not.toHaveBeenCalled();
    expect(mockedExec).not.toHaveBeenCalledWith(
      "sudo",
      expect.arrayContaining(["chown"]),
    );
    expect(result.cacheHit).toBe(false);
  });

  it("caches only the compiler subtree, not the whole SDK", async () => {
    await installDebian(baseInputs);

    const cacheDir = "/opt/nvidia/hpc_sdk/Linux_x86_64/24.1/compilers";
    const key = expect.stringMatching(/^nvhpc-compilers-validated-v2-/);
    expect(mockedCache.restoreCache).toHaveBeenCalledWith([cacheDir], key);
    expect(mockedCache.saveCache).toHaveBeenCalledWith([cacheDir], key);
  });

  it("does not write global APT settings or rewrite Ubuntu mirrors", async () => {
    await installDebian(baseInputs);

    expect(mockedExec).not.toHaveBeenCalledWith(
      "sudo",
      expect.arrayContaining([
        // Scoped-update options (`Dir::Etc::SourceList=...`) are runtime
        // overrides, not file writes, so only real /etc/apt paths are checked.
        expect.stringMatching(
          /apt\.conf\.d|\/etc\/apt\/sources\.list|ubuntu\.sources/,
        ),
      ]),
    );
  });

  it("scopes apt-get update to the NVIDIA repository", async () => {
    await installDebian(baseInputs);

    // Unrelated repositories baked into the runner image (e.g. transient
    // packages.microsoft.com failures) must not break the nvhpc install.
    expect(mockedExec).toHaveBeenCalledWith(
      "sudo",
      expect.arrayContaining([
        "apt-get",
        "update",
        "-o",
        "Dir::Etc::SourceList=sources.list.d/nvhpc.list",
        "-o",
        "Dir::Etc::SourceParts=-",
      ]),
    );
  });

  it("allows 25 minutes for the nvhpc apt install", async () => {
    await installDebian(baseInputs);

    expect(mockedExec).toHaveBeenCalledWith(
      "sudo",
      expect.arrayContaining(["25m", "apt-get", "install", "nvhpc-24-1"]),
    );
  });

  it("falls back to the versioned tarball after one apt install failure", async () => {
    const inputs = { ...baseInputs, version: "26.3" };
    mockedGetExecOutput.mockImplementation(async (command, args) => ({
      stdout:
        command === "dpkg-query"
          ? "install ok installed install ok installed"
          : "",
      stderr: "",
      exitCode:
        command === "curl" &&
        args?.some((arg) => arg.includes("_cuda_13.1.tar.gz"))
          ? 0
          : command === "dpkg-query"
            ? 0
            : 22,
    }));
    mockedExec.mockImplementation(async (commandLine, args, options) => {
      if (commandLine === "nvfortran" && args?.[0] === "--version") {
        options?.listeners?.stdout?.(Buffer.from("nvfortran 26.3-0"));
      }
      if (
        commandLine === "sudo" &&
        args?.includes("apt-get") &&
        args.includes("nvhpc-26-3")
      ) {
        throw new Error("404 Not Found");
      }
      return 0;
    });

    await installDebian(inputs);

    expect(
      mockedExec.mock.calls.filter(
        ([command, args]) =>
          command === "sudo" &&
          args?.includes("apt-get") &&
          args.includes("nvhpc-26-3"),
      ),
    ).toHaveLength(1);
    expect(mockedExec).toHaveBeenCalledWith(
      "curl",
      expect.arrayContaining([
        "-o",
        expect.stringContaining("nvhpc_2026_263_Linux_x86_64_cuda_13.1.tar.gz"),
        "https://developer.download.nvidia.com/hpc-sdk/26.3/nvhpc_2026_263_Linux_x86_64_cuda_13.1.tar.gz",
      ]),
    );
    expect(mockedExec).toHaveBeenCalledWith(
      "sudo",
      expect.arrayContaining([
        "env",
        "NVHPC_SILENT=true",
        "NVHPC_INSTALL_DIR=/opt/nvidia/hpc_sdk",
        "NVHPC_INSTALL_TYPE=single",
        expect.stringContaining(
          "nvhpc_2026_263_Linux_x86_64_cuda_13.1/install",
        ),
      ]),
    );
  });

  it("falls back to the 13.3 tarball for version 26.9", async () => {
    const inputs = { ...baseInputs, version: "26.9" };
    mockedGetExecOutput.mockImplementation(async (command, args) => ({
      stdout:
        command === "dpkg-query"
          ? "install ok installed install ok installed"
          : "",
      stderr: "",
      exitCode:
        command === "curl" &&
        args?.some((arg) => arg.includes("_cuda_13.3.tar.gz"))
          ? 0
          : command === "dpkg-query"
            ? 0
            : 22,
    }));
    mockedExec.mockImplementation(async (commandLine, args, options) => {
      if (commandLine === "nvfortran" && args?.[0] === "--version") {
        options?.listeners?.stdout?.(Buffer.from("nvfortran 26.9-0"));
      }
      if (
        commandLine === "sudo" &&
        args?.includes("apt-get") &&
        args.includes("nvhpc-26-9")
      ) {
        throw new Error("404 Not Found");
      }
      return 0;
    });

    await installDebian(inputs);

    expect(mockedExec).toHaveBeenCalledWith(
      "sudo",
      expect.arrayContaining(["apt-get", "install", "nvhpc-26-9"]),
    );
    expect(mockedExec).toHaveBeenCalledWith(
      "curl",
      expect.arrayContaining([
        "-o",
        expect.stringContaining("nvhpc_2026_269_Linux_x86_64_cuda_13.3.tar.gz"),
        "https://developer.download.nvidia.com/hpc-sdk/26.9/nvhpc_2026_269_Linux_x86_64_cuda_13.3.tar.gz",
      ]),
    );
    expect(mockedExec).toHaveBeenCalledWith(
      "sudo",
      expect.arrayContaining([
        "env",
        "NVHPC_SILENT=true",
        "NVHPC_INSTALL_DIR=/opt/nvidia/hpc_sdk",
        "NVHPC_INSTALL_TYPE=single",
        expect.stringContaining(
          "nvhpc_2026_269_Linux_x86_64_cuda_13.3/install",
        ),
      ]),
    );
  });

  it("falls back to the 13.4 tarball for version 26.11", async () => {
    const inputs = { ...baseInputs, version: "26.11" };
    mockedGetExecOutput.mockImplementation(async (command, args) => ({
      stdout:
        command === "dpkg-query"
          ? "install ok installed install ok installed"
          : "",
      stderr: "",
      exitCode:
        command === "curl" &&
        args?.some((arg) => arg.includes("_cuda_13.4.tar.gz"))
          ? 0
          : command === "dpkg-query"
            ? 0
            : 22,
    }));
    mockedExec.mockImplementation(async (commandLine, args, options) => {
      if (commandLine === "nvfortran" && args?.[0] === "--version") {
        options?.listeners?.stdout?.(Buffer.from("nvfortran 26.11-0"));
      }
      if (
        commandLine === "sudo" &&
        args?.includes("apt-get") &&
        args.includes("nvhpc-26-11")
      ) {
        throw new Error("404 Not Found");
      }
      return 0;
    });

    await installDebian(inputs);

    expect(mockedExec).toHaveBeenCalledWith(
      "sudo",
      expect.arrayContaining(["apt-get", "install", "nvhpc-26-11"]),
    );
    expect(mockedExec).toHaveBeenCalledWith(
      "curl",
      expect.arrayContaining([
        "-o",
        expect.stringContaining(
          "nvhpc_2026_2611_Linux_x86_64_cuda_13.4.tar.gz",
        ),
        "https://developer.download.nvidia.com/hpc-sdk/26.11/nvhpc_2026_2611_Linux_x86_64_cuda_13.4.tar.gz",
      ]),
    );
    expect(mockedExec).toHaveBeenCalledWith(
      "sudo",
      expect.arrayContaining([
        "env",
        "NVHPC_SILENT=true",
        "NVHPC_INSTALL_DIR=/opt/nvidia/hpc_sdk",
        "NVHPC_INSTALL_TYPE=single",
        expect.stringContaining(
          "nvhpc_2026_2611_Linux_x86_64_cuda_13.4/install",
        ),
      ]),
    );
  });

  it("retries the tarball install when the first curl download fails", async () => {
    const inputs = { ...baseInputs, version: "20.7" };
    let tarballDownloads = 0;
    mockedGetExecOutput.mockImplementation(async (command) => ({
      stdout:
        command === "dpkg-query"
          ? "install ok installed install ok installed"
          : "",
      stderr: "",
      exitCode: 0,
    }));
    mockedExec.mockImplementation(async (commandLine, args, options) => {
      if (commandLine === "nvfortran" && args?.[0] === "--version") {
        options?.listeners?.stdout?.(Buffer.from("nvfortran 20.7-0"));
      }
      if (
        commandLine === "curl" &&
        args?.some(
          (arg) => typeof arg === "string" && arg.includes("nvhpc_2020_207_"),
        )
      ) {
        tarballDownloads += 1;
        if (tarballDownloads === 1) {
          throw new Error("curl: (92) HTTP/2 framing layer error");
        }
      }
      return 0;
    });

    jest.useFakeTimers();
    const installPromise = installDebian(inputs);

    // 20.7 skips APT and goes straight to the tarball path. The first
    // download fails, so we advance past the 15s backoff and let the
    // second attempt succeed.
    for (let i = 0; i < 10; i++) await Promise.resolve();
    jest.advanceTimersByTime(15_000);
    for (let i = 0; i < 10; i++) await Promise.resolve();

    await installPromise;
    jest.useRealTimers();

    // The tarball path runs directly for 20.7 (no APT attempt) and is retried
    // once on failure. We expect exactly 2 download attempts, but the first
    // attempt throws before reaching the installer, so only the second
    // attempt actually invokes the NVIDIA installer.
    expect(tarballDownloads).toBe(2);
    expect(
      mockedExec.mock.calls.filter(
        ([command, args]) =>
          command === "sudo" && args?.includes("NVHPC_SILENT=true"),
      ),
    ).toHaveLength(1);
  });

  it("uses the CUDA 11.0 Arm tarball directly for version 20.9", async () => {
    const inputs = {
      ...baseInputs,
      version: "20.9",
      arch: Arch.ARM64,
    };

    await installDebian(inputs);

    expect(mockedExec).not.toHaveBeenCalledWith(
      "bash",
      expect.arrayContaining([
        "-c",
        expect.stringContaining("nvidia-hpcsdk-archive-keyring"),
      ]),
    );
    expect(mockedExec).toHaveBeenCalledWith(
      "curl",
      expect.arrayContaining([
        "-o",
        expect.stringContaining(
          "nvhpc_2020_209_Linux_aarch64_cuda_11.0.tar.gz",
        ),
        "https://developer.download.nvidia.com/hpc-sdk/20.9/nvhpc_2020_209_Linux_aarch64_cuda_11.0.tar.gz",
      ]),
    );
  });

  it("downloads and extracts the tarball under RUNNER_TEMP", async () => {
    const originalRunnerTemp = process.env.RUNNER_TEMP;
    const runnerTemp = fs.mkdtempSync(
      path.join(os.tmpdir(), "setup-fortran-nvhpc-tests-"),
    );
    process.env.RUNNER_TEMP = runnerTemp;

    try {
      await installDebian({ ...baseInputs, version: "20.9" });

      const curlArgs = mockedExec.mock.calls.find(
        ([command, args]) =>
          command === "curl" && args?.includes("-o") && args.includes("-4"),
      )?.[1] as string[];
      expect(curlArgs[curlArgs.indexOf("-o") + 1].startsWith(runnerTemp)).toBe(
        true,
      );

      const tarArgs = mockedExec.mock.calls.find(
        ([command]) => command === "tar",
      )?.[1] as string[];
      expect(tarArgs[tarArgs.indexOf("-C") + 1].startsWith(runnerTemp)).toBe(
        true,
      );
    } finally {
      if (originalRunnerTemp === undefined) delete process.env.RUNNER_TEMP;
      else process.env.RUNNER_TEMP = originalRunnerTemp;
      fs.rmSync(runnerTemp, { recursive: true, force: true });
    }
  });

  describe("installDebianNg", () => {
    const ngInputs: Inputs = {
      ...baseInputs,
      compiler: Compiler.NVFortranNg,
      version: "26.11ng",
    };
    const installDir =
      "/opt/nvidia/hpc_sdk/Linux_x86_64/2026/26.11ng/compilers";
    const nvfortran = `${installDir}/bin/nvfortran`;

    function mockNgPackages(
      stdout = `/usr/local/bin/nvfortran\n${nvfortran}\n`,
    ): void {
      mockedGetExecOutput.mockResolvedValue({
        stdout,
        exitCode: 0,
        stderr: "",
      });
      mockedExec.mockImplementation(async (commandLine, args, options) => {
        if (commandLine === nvfortran && args?.[0] === "--version") {
          options?.listeners?.stdout?.(Buffer.from("nvfortran 26.11ng-beta"));
        }
        return 0;
      });
    }

    it("installs the NG apt package and locates the compiler from the package", async () => {
      mockNgPackages();

      const result = await installDebianNg(ngInputs);

      expect(mockedExec).toHaveBeenCalledWith("bash", [
        "-c",
        expect.stringContaining("hpc-sdk/ngbeta/ubuntu/amd64"),
      ]);
      expect(mockedExec).toHaveBeenCalledWith(
        "sudo",
        expect.arrayContaining(["apt-get", "install", "nvhpc-26-11ng-beta"]),
      );
      expect(mockedGetExecOutput).toHaveBeenCalledWith(
        "dpkg-query",
        ["-L", "nvhpc-26-11ng-beta"],
        expect.objectContaining({ ignoreReturnCode: true }),
      );
      expect(core.addPath).toHaveBeenCalledWith(`${installDir}/bin`);
      expect(mockedExportVariable).toHaveBeenCalledWith(
        "LD_LIBRARY_PATH",
        expect.stringContaining(`${installDir}/lib`),
      );
      expect(result).toMatchObject({
        version: "nvfortran 26.11ng-beta",
        fc: "nvfortran",
        cc: "nvc",
        cxx: "nvc++",
        cacheHit: false,
      });
    });

    it("uses the arm64 NG repository on ARM64", async () => {
      mockNgPackages();

      await installDebianNg({ ...ngInputs, arch: Arch.ARM64 });

      expect(mockedExec).toHaveBeenCalledWith("bash", [
        "-c",
        expect.stringContaining("hpc-sdk/ngbeta/ubuntu/arm64"),
      ]);
    });

    it("fails when the NG package does not contain nvfortran", async () => {
      mockNgPackages("/usr/share/doc/nvhpc/copyright\n");

      await expect(installDebianNg(ngInputs)).rejects.toThrow(
        /Could not locate nvfortran/,
      );
    });

    it("rejects versions without a package mapping", async () => {
      await expect(
        installDebianNg({ ...ngInputs, version: "26.9ng" }),
      ).rejects.toThrow(/not supported on linux/);
    });
  });
});
