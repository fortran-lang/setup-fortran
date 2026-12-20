import * as core from "@actions/core";
import * as exec from "@actions/exec";
import * as fs from "fs";
import { installDarwin } from "../../../src/installers/lfortran/darwin";
import { Arch, Compiler, OS, Msystem, type Inputs } from "../../../src/types";

jest.mock("@actions/core");
jest.mock("@actions/exec");
jest.mock("../../../src/verify_download");
jest.mock("fs", () => ({
  ...jest.requireActual("fs"),
  existsSync: jest.fn(),
  mkdirSync: jest.fn(),
}));

describe("installDarwin (LFortran)", () => {
  const mockedExec = exec.exec as jest.MockedFunction<typeof exec.exec>;
  const mockedFs = fs as jest.Mocked<typeof fs>;
  const mockedExportVariable = core.exportVariable as jest.MockedFunction<
    typeof core.exportVariable
  >;
  let environmentCreated: boolean;

  const baseInputs: Inputs = {
    compiler: Compiler.LFortran,
    version: "0.63.0",
    os: OS.MacOS,
    osVersion: "13",
    arch: Arch.X64,
    cleanupDisk: "false",
    updateEnvironment: true,
    cache: true,
    msystem: Msystem.Native,
  };

  const defaultExecImplementation = async (
    commandLine: string,
    args?: string[],
    options?: exec.ExecOptions,
  ): Promise<number> => {
    if (args?.[0] === "create") environmentCreated = true;
    if (
      commandLine.includes("micromamba") &&
      args?.[0] === "run" &&
      args?.[3] === "lfortran" &&
      args?.[4] === "--version"
    ) {
      if (options?.listeners?.stdout) {
        options.listeners.stdout(Buffer.from("LFortran version 0.63.0"));
      }
    }
    if (commandLine === "xcrun" && args?.[0] === "--show-sdk-path") {
      if (options?.listeners?.stdout) {
        options.listeners.stdout(Buffer.from("/path/to/SDK"));
      }
    }
    return 0;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    environmentCreated = false;
    mockedFs.existsSync.mockImplementation(() => environmentCreated);
    mockedExec.mockImplementation(defaultExecImplementation);
  });

  it("downloads Micromamba", async () => {
    await installDarwin(baseInputs);

    expect(mockedExec).toHaveBeenCalledWith("curl", [
      "-fsSL",
      "--retry",
      "3",
      "--retry-all-errors",
      "--retry-delay",
      "15",
      "-o",
      expect.stringContaining("micromamba"),
      expect.stringContaining("conda-forge/osx-64/micromamba-"),
    ]);
    expect(mockedExec).toHaveBeenCalledWith("chmod", [
      "+x",
      expect.stringContaining("micromamba"),
    ]);
  });

  it("retries the Micromamba download after a transient failure", async () => {
    jest.useFakeTimers();
    try {
      let curlAttempts = 0;
      mockedExec.mockImplementation(async (commandLine, args, options) => {
        if (commandLine === "curl") {
          curlAttempts++;
          if (curlAttempts === 1) {
            throw new Error("Resolving timed out after 30000 milliseconds");
          }
        }
        return defaultExecImplementation(commandLine, args, options);
      });

      const installation = installDarwin(baseInputs);
      await jest.advanceTimersByTimeAsync(15_000);
      await installation;

      expect(curlAttempts).toBe(2);
      expect(core.info).toHaveBeenCalledWith(
        expect.stringContaining("Micromamba install failed (attempt 1/3)"),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it("installs lfortran via micromamba", async () => {
    await installDarwin(baseInputs);

    expect(mockedExec).toHaveBeenCalledWith(
      expect.stringContaining("micromamba"),
      expect.arrayContaining([
        "create",
        "-y",
        "-p",
        expect.stringContaining("0.63.0"),
        "lfortran==0.63.0",
      ]),
      expect.objectContaining({ ignoreReturnCode: true }),
    );
  });

  it("reuses a valid environment on a second invocation", async () => {
    await installDarwin(baseInputs);
    await installDarwin(baseInputs);

    expect(
      mockedExec.mock.calls.filter(([command]) => command === "curl"),
    ).toHaveLength(1);
  });

  it("exports environment variables and SDKROOT", async () => {
    await installDarwin(baseInputs);

    expect(core.addPath).toHaveBeenCalledWith(expect.stringContaining("bin"));
    expect(mockedExportVariable).toHaveBeenCalledWith(
      "SDKROOT",
      "/path/to/SDK",
    );
  });

  it("resolves and returns the installed version", async () => {
    const result = await installDarwin(baseInputs);
    expect(result).toEqual({
      version: "LFortran version 0.63.0",
      fc: expect.stringContaining("lfortran"),
      cc: "clang",
      cxx: "clang++",
      cacheHit: false,
    });
  });
});
