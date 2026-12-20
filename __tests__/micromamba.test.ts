import * as exec from "@actions/exec";
import * as fs from "fs";
import { installMicromamba, micromambaInstaller } from "../src/micromamba";
import { verifySha256 } from "../src/verify_download";
import { Arch, OS } from "../src/types";

jest.mock("@actions/exec");
jest.mock("../src/verify_download");
jest.mock("fs", () => ({
  ...jest.requireActual("fs"),
  existsSync: jest.fn(),
  mkdirSync: jest.fn(),
  rmSync: jest.fn(),
}));

describe("Micromamba installer metadata", () => {
  it.each([
    [OS.Linux, Arch.X64],
    [OS.Linux, Arch.ARM64],
    [OS.MacOS, Arch.X64],
    [OS.MacOS, Arch.ARM64],
    [OS.Windows, Arch.X64],
  ])("pins an immutable conda-forge package for %s %s", (os, arch) => {
    const installer = micromambaInstaller(os, arch);

    expect(installer.url).toMatch(
      /^https:\/\/conda\.anaconda\.org\/conda-forge\/[a-z0-9-]+\/micromamba-\d+\.\d+\.\d+-\d+\.tar\.bz2$/,
    );
    expect(installer.filename).toMatch(/^micromamba-.*\.tar\.bz2$/);
    expect(installer.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects unsupported platforms", () => {
    expect(() => micromambaInstaller(OS.Windows, Arch.ARM64)).toThrow(
      "unavailable",
    );
  });
});

describe("installMicromamba", () => {
  const mockedExec = exec.exec as jest.MockedFunction<typeof exec.exec>;
  const mockedVerify = verifySha256 as jest.MockedFunction<typeof verifySha256>;
  const mockedFs = fs as jest.Mocked<typeof fs>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockedExec.mockResolvedValue(0);
    mockedVerify.mockResolvedValue(undefined);
    mockedFs.existsSync.mockReturnValue(false);
  });

  it("downloads, verifies and extracts the unix binary", async () => {
    const installer = micromambaInstaller(OS.Linux, Arch.X64);

    await installMicromamba(installer, "/opt/micromamba");

    const archive = expect.stringContaining("micromamba-2.10.0-0.tar.bz2");
    expect(mockedExec).toHaveBeenNthCalledWith(
      1,
      "curl",
      expect.arrayContaining(["-o", archive, installer.url]),
    );
    expect(mockedVerify).toHaveBeenCalledWith(archive, installer.sha256);
    expect(mockedExec).toHaveBeenNthCalledWith(
      2,
      '"tar"',
      ["-xf", "micromamba-2.10.0-0.tar.bz2", "bin/micromamba"],
      { cwd: "/opt/micromamba" },
    );
    expect(mockedFs.rmSync).toHaveBeenCalledWith(archive, { force: true });
  });

  it("strips package directories for the Windows binary", async () => {
    const installer = micromambaInstaller(OS.Windows, Arch.X64);

    await installMicromamba(installer, "C:\\micromamba");

    expect(mockedExec).toHaveBeenNthCalledWith(
      2,
      '"tar"',
      [
        "-xf",
        "micromamba-2.10.0-0.tar.bz2",
        "--strip-components=2",
        "Library/bin/micromamba.exe",
      ],
      { cwd: "C:\\micromamba" },
    );
  });

  it("removes the archive when extraction fails", async () => {
    mockedExec.mockImplementation(async (commandLine) => {
      if (commandLine === '"tar"') throw new Error("extraction failed");
      return 0;
    });

    await expect(
      installMicromamba(
        micromambaInstaller(OS.Linux, Arch.X64),
        "/opt/micromamba",
      ),
    ).rejects.toThrow("extraction failed");
    expect(mockedFs.rmSync).toHaveBeenCalledWith(
      expect.stringContaining("micromamba-2.10.0-0.tar.bz2"),
      { force: true },
    );
  });

  describe("Windows tar selection", () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(
      process,
      "platform",
    );

    const withPlatform = async (
      platform: NodeJS.Platform,
      fn: () => Promise<void>,
    ): Promise<void> => {
      Object.defineProperty(process, "platform", { value: platform });
      try {
        await fn();
      } finally {
        Object.defineProperty(process, "platform", originalPlatform!);
      }
    };

    it("prefers Git's GNU tar over the system bsdtar", async () => {
      mockedFs.existsSync.mockReturnValue(true);

      await withPlatform("win32", async () => {
        const installer = micromambaInstaller(OS.Windows, Arch.X64);
        await installMicromamba(installer, "C:\\micromamba");

        expect(mockedFs.existsSync).toHaveBeenCalledWith(
          expect.stringContaining("Git"),
        );
        expect(mockedExec).toHaveBeenNthCalledWith(
          2,
          // Quoted: the path contains a space and @actions/exec parses it.
          expect.stringMatching(/^".*Git.*tar\.exe"$/),
          [
            "-xf",
            "micromamba-2.10.0-0.tar.bz2",
            "--strip-components=2",
            "Library/bin/micromamba.exe",
          ],
          { cwd: "C:\\micromamba" },
        );
      });
    });

    it("falls back to the PATH tar when Git's tar is missing", async () => {
      mockedFs.existsSync.mockReturnValue(false);

      await withPlatform("win32", async () => {
        const installer = micromambaInstaller(OS.Windows, Arch.X64);
        await installMicromamba(installer, "C:\\micromamba");

        expect(mockedExec).toHaveBeenNthCalledWith(
          2,
          '"tar"',
          expect.arrayContaining(["--strip-components=2"]),
          { cwd: "C:\\micromamba" },
        );
      });
    });
  });
});
