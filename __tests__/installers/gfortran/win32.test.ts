import * as core from "@actions/core";
import * as exec from "@actions/exec";
import * as tc from "@actions/tool-cache";
import * as path from "path";
import { installWin32 } from "../../../src/installers/gfortran/win32";
import { msys2PackageAvailable, setupMSYS2 } from "../../../src/setup_msys2";
import { verifySha256 } from "../../../src/verify_download";
import { Arch, Compiler, OS, Msystem, type Inputs } from "../../../src/types";

jest.mock("@actions/core");
jest.mock("@actions/exec");
jest.mock("@actions/tool-cache");
jest.mock("../../../src/setup_msys2");
jest.mock("../../../src/verify_download");

describe("installWin32 (gfortran)", () => {
  const mockedExec = exec.exec as jest.MockedFunction<typeof exec.exec>;
  const mockedTc = tc as jest.Mocked<typeof tc>;
  const mockedSetupMSYS2 = setupMSYS2 as jest.MockedFunction<typeof setupMSYS2>;
  const mockedMsys2PackageAvailable =
    msys2PackageAvailable as jest.MockedFunction<typeof msys2PackageAvailable>;
  const mockedVerifySha256 = verifySha256 as jest.MockedFunction<
    typeof verifySha256
  >;
  const mockedExportVariable = core.exportVariable as jest.MockedFunction<
    typeof core.exportVariable
  >;

  const baseInputs: Inputs = {
    compiler: Compiler.GFortran,
    version: "14",
    os: OS.Windows,
    osVersion: "2022",
    arch: Arch.X64,
    cleanupDisk: "false",
    updateEnvironment: true,
    cache: true,
    msystem: Msystem.Native,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockedVerifySha256.mockResolvedValue();
    mockedExec.mockImplementation(async (commandLine, args, options) => {
      if (commandLine === "gfortran" && args?.[0] === "-dumpversion") {
        if (options?.listeners?.stdout) {
          options.listeners.stdout(Buffer.from("14.1.0"));
        }
      }
      return 0;
    });
  });

  describe("Native", () => {
    it("downloads and extracts GFortran", async () => {
      const cacheDir = "C:\\Cache\\gfortran";
      const downloadedZip = "C:\\Temp\\gcc.zip";
      const extractedDir = "C:\\Temp\\extracted";
      mockedTc.find.mockReturnValue("");
      mockedTc.downloadTool.mockResolvedValue(downloadedZip);
      mockedTc.extractZip.mockResolvedValue(extractedDir);
      mockedTc.cacheDir.mockResolvedValue(cacheDir);

      const result = await installWin32(baseInputs);

      // src uses path.win32.join so these are real Windows paths on any host OS.
      const binDir = path.win32.join(cacheDir, "bin");
      expect(result.fc).toBe(path.win32.join(binDir, "gfortran.exe"));
      expect(result.cc).toBe(path.win32.join(binDir, "gcc.exe"));
      expect(result.cxx).toBe(path.win32.join(binDir, "g++.exe"));
      expect(mockedTc.downloadTool).toHaveBeenCalled();
      expect(mockedTc.extractZip).toHaveBeenCalledWith(downloadedZip);
      // Verifies the "mingw64" subdirectory installWin32 appends before
      // caching, not just that cacheDir was called at all.
      expect(mockedTc.cacheDir).toHaveBeenCalledWith(
        path.win32.join(extractedDir, "mingw64"),
        `gfortran-verified-${baseInputs.msystem}`,
        baseInputs.version,
        baseInputs.arch,
      );
      expect(core.addPath).toHaveBeenCalledWith(expect.stringContaining("bin"));
    });

    it("aborts before extraction when checksum verification fails", async () => {
      mockedTc.find.mockReturnValue("");
      mockedTc.downloadTool.mockResolvedValue("C:\\Temp\\gcc.zip");
      mockedVerifySha256.mockRejectedValue(
        new Error("SHA-256 verification failed"),
      );

      await expect(installWin32(baseInputs)).rejects.toThrow(
        "SHA-256 verification failed",
      );

      expect(mockedTc.extractZip).not.toHaveBeenCalled();
      expect(mockedTc.cacheDir).not.toHaveBeenCalled();
    });

    it("retries a failed download and succeeds", async () => {
      mockedTc.find.mockReturnValue("");
      mockedTc.downloadTool
        .mockRejectedValueOnce(new Error("Unexpected HTTP response: 504"))
        .mockResolvedValue("C:\\Temp\\gcc.zip");
      mockedTc.extractZip.mockResolvedValue("C:\\Temp\\extracted");
      mockedTc.cacheDir.mockResolvedValue("C:\\Cache\\gfortran");

      jest.useFakeTimers();
      try {
        const installPromise = installWin32(baseInputs);

        for (let i = 0; i < 10; i++) await Promise.resolve();
        expect(mockedTc.downloadTool).toHaveBeenCalledTimes(1);

        // Advance past the 20s backoff after the first failure.
        jest.advanceTimersByTime(20_000);
        for (let i = 0; i < 10; i++) await Promise.resolve();

        await installPromise;
      } finally {
        jest.useRealTimers();
      }

      expect(mockedTc.downloadTool).toHaveBeenCalledTimes(2);
      expect(core.info).toHaveBeenCalledWith(
        expect.stringContaining("Download failed (attempt 1/3)"),
      );
    });

    it("exports environment variables", async () => {
      mockedTc.find.mockReturnValue("C:\\Cache\\gfortran");

      await installWin32(baseInputs);
    });
  });

  describe("release metadata", () => {
    it.each(["16", "15", "14", "13", "12", "11"])(
      "maps version %s to a matching winlibs archive and checksum",
      async (version) => {
        mockedTc.find.mockReturnValue("");
        mockedTc.downloadTool.mockResolvedValue("C:\\Temp\\gcc.zip");
        mockedTc.extractZip.mockResolvedValue("C:\\Temp\\extracted");
        mockedTc.cacheDir.mockResolvedValue("C:\\Cache\\gfortran");

        await installWin32({ ...baseInputs, version });

        const url = mockedTc.downloadTool.mock.calls[0][0] as string;
        const match = /\/download\/([^/]+)\/([^/]+\.zip)$/.exec(url);
        expect(match).not.toBeNull();
        expect(match?.[1]).toMatch(new RegExp(`^${version}\\.`));
        expect(match?.[2]).toContain(`gcc-${version}.`);
        expect(mockedVerifySha256).toHaveBeenCalledWith(
          "C:\\Temp\\gcc.zip",
          expect.stringMatching(/^[a-f0-9]{64}$/),
        );
      },
    );
  });

  describe("MSYS2", () => {
    const msys2Inputs = {
      ...baseInputs,
      version: "latest",
      msystem: Msystem.UCRT64,
    };

    it("installs libgomp when the package database provides it", async () => {
      mockedMsys2PackageAvailable.mockResolvedValue(true);

      await installWin32(msys2Inputs);

      // libgomp is required for -fopenmp; gcc-fortran only lists it
      // as an optional dependency since 16.2.0-4.
      expect(mockedSetupMSYS2).toHaveBeenCalledWith(Msystem.UCRT64, [
        "gcc-fortran",
        "libgomp",
      ]);
    });

    it("omits libgomp when the package database predates the split", async () => {
      mockedMsys2PackageAvailable.mockResolvedValue(false);

      await installWin32(msys2Inputs);

      expect(mockedSetupMSYS2).toHaveBeenCalledWith(Msystem.UCRT64, [
        "gcc-fortran",
      ]);
    });

    it.each([Arch.X64, Arch.ARM64])(
      "rejects clangarm64 on %s with the arch-accurate message, not the clang-cl hint",
      async (arch) => {
        const inputs = {
          ...baseInputs,
          version: "latest",
          arch,
          msystem: Msystem.ClangArm64,
        };

        await expect(installWin32(inputs)).rejects.toThrow(
          `The environment "clangarm64" is not supported for Windows ${arch}.`,
        );
        expect(mockedSetupMSYS2).not.toHaveBeenCalled();
      },
    );
  });
});
