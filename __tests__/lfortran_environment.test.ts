import * as core from "@actions/core";
import * as exec from "@actions/exec";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  applyMicromambaTimeoutEnv,
  micromambaCreateWithRetry,
} from "../src/lfortran_environment";

jest.mock("@actions/core");
jest.mock("@actions/exec");

const mockedExec = exec.exec as jest.MockedFunction<typeof exec.exec>;
const mockedInfo = core.info as jest.MockedFunction<typeof core.info>;

const MICROMAMBA_BIN = "/tool-cache/micromamba/bin/micromamba";
const ROOT_PREFIX = "/tool-cache/mamba";
const CREATE_ARGS = [
  "create",
  "-y",
  "-p",
  "/tool-cache/env",
  "-c",
  "conda-forge",
  "lfortran==0.63.0",
];

beforeEach(() => {
  // resetAllMocks (not clearAllMocks) drops any lingering mock implementation
  // so each test starts from a clean, default-resolving exec mock.
  jest.resetAllMocks();
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

describe("micromambaCreateWithRetry", () => {
  it("creates the environment on the first attempt without retrying", async () => {
    mockedExec.mockResolvedValue(0);

    await micromambaCreateWithRetry(MICROMAMBA_BIN, CREATE_ARGS, ROOT_PREFIX);

    expect(mockedExec).toHaveBeenCalledTimes(1);
    expect(mockedInfo).not.toHaveBeenCalled();
  });

  it("runs micromamba with ignoreReturnCode and a scoped root prefix", async () => {
    mockedExec.mockResolvedValue(0);

    await micromambaCreateWithRetry(MICROMAMBA_BIN, CREATE_ARGS, ROOT_PREFIX);

    expect(mockedExec).toHaveBeenCalledWith(
      MICROMAMBA_BIN,
      CREATE_ARGS,
      expect.objectContaining({
        ignoreReturnCode: true,
        env: expect.objectContaining({ MAMBA_ROOT_PREFIX: ROOT_PREFIX }),
      }),
    );
  });

  it("retries once and succeeds after a transient failure", async () => {
    mockedExec.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

    const install = micromambaCreateWithRetry(
      MICROMAMBA_BIN,
      CREATE_ARGS,
      ROOT_PREFIX,
    );

    await jest.advanceTimersByTimeAsync(15_000);
    await install;

    expect(mockedExec).toHaveBeenCalledTimes(2);
    expect(mockedInfo).toHaveBeenCalledTimes(1);
    expect(mockedInfo).toHaveBeenCalledWith(
      "micromamba create failed (attempt 1/3), retrying in 15s...",
    );
  });

  it("escalates the backoff before each subsequent retry", async () => {
    mockedExec
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(0);

    const install = micromambaCreateWithRetry(
      MICROMAMBA_BIN,
      CREATE_ARGS,
      ROOT_PREFIX,
    );

    await jest.advanceTimersByTimeAsync(15_000);
    expect(mockedExec).toHaveBeenCalledTimes(2);
    expect(mockedInfo).toHaveBeenNthCalledWith(
      1,
      "micromamba create failed (attempt 1/3), retrying in 15s...",
    );

    await jest.advanceTimersByTimeAsync(30_000);
    await install;

    expect(mockedExec).toHaveBeenCalledTimes(3);
    expect(mockedInfo).toHaveBeenNthCalledWith(
      2,
      "micromamba create failed (attempt 2/3), retrying in 30s...",
    );
  });

  it("gives up after exhausting all retries", async () => {
    mockedExec.mockResolvedValue(1);

    const install = micromambaCreateWithRetry(
      MICROMAMBA_BIN,
      CREATE_ARGS,
      ROOT_PREFIX,
      3,
    );
    const expectation = expect(install).rejects.toThrow(
      "micromamba create failed after 3 attempts.",
    );

    await jest.advanceTimersByTimeAsync(15_000);
    await jest.advanceTimersByTimeAsync(30_000);
    await expectation;

    expect(mockedExec).toHaveBeenCalledTimes(3);
    expect(mockedInfo).toHaveBeenCalledTimes(2);
  });

  it("removes a partial non-conda prefix before retrying", async () => {
    const prefix = fs.mkdtempSync(
      path.join(os.tmpdir(), "setup-fortran-prefix-"),
    );
    fs.mkdirSync(path.join(prefix, "partial"));
    try {
      mockedExec.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

      const install = micromambaCreateWithRetry(
        MICROMAMBA_BIN,
        ["create", "-y", "-p", prefix, "lfortran==0.63.0"],
        ROOT_PREFIX,
      );
      await jest.advanceTimersByTimeAsync(15_000);
      await install;

      expect(fs.existsSync(prefix)).toBe(false);
      expect(mockedInfo).toHaveBeenCalledWith(
        expect.stringContaining("Removing partial non-conda environment"),
      );
    } finally {
      fs.rmSync(prefix, { recursive: true, force: true });
    }
  });

  it("keeps a prefix that already looks like a conda env", async () => {
    const prefix = fs.mkdtempSync(
      path.join(os.tmpdir(), "setup-fortran-prefix-"),
    );
    fs.mkdirSync(path.join(prefix, "conda-meta"));
    try {
      mockedExec.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

      const install = micromambaCreateWithRetry(
        MICROMAMBA_BIN,
        ["create", "-y", "-p", prefix, "lfortran==0.63.0"],
        ROOT_PREFIX,
      );
      await jest.advanceTimersByTimeAsync(15_000);
      await install;

      expect(fs.existsSync(prefix)).toBe(true);
    } finally {
      fs.rmSync(prefix, { recursive: true, force: true });
    }
  });

  it("does not warn or retry when only one attempt is allowed", async () => {
    mockedExec.mockResolvedValue(1);

    await expect(
      micromambaCreateWithRetry(MICROMAMBA_BIN, CREATE_ARGS, ROOT_PREFIX, 1),
    ).rejects.toThrow("micromamba create failed after 1 attempts.");

    expect(mockedExec).toHaveBeenCalledTimes(1);
    expect(mockedInfo).not.toHaveBeenCalled();
  });
});

describe("applyMicromambaTimeoutEnv", () => {
  const NETWORK_ENV_KEYS = [
    "MAMBA_REMOTE_CONNECT_TIMEOUT_SECS",
    "MAMBA_REMOTE_MAX_RETRIES",
    "MAMBA_REMOTE_BACKOFF_FACTOR",
    "MAMBA_NO_LOW_SPEED_LIMIT",
  ] as const;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = {};
    for (const key of NETWORK_ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of NETWORK_ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it("sets micromamba network settings", () => {
    applyMicromambaTimeoutEnv();

    expect(process.env.MAMBA_REMOTE_CONNECT_TIMEOUT_SECS).toBe("120");
    expect(process.env.MAMBA_REMOTE_MAX_RETRIES).toBe("5");
    expect(process.env.MAMBA_REMOTE_BACKOFF_FACTOR).toBe("2");
    expect(process.env.MAMBA_NO_LOW_SPEED_LIMIT).toBe("1");
  });

  it("does not override values already set by the user", () => {
    process.env.MAMBA_REMOTE_CONNECT_TIMEOUT_SECS = "42";

    applyMicromambaTimeoutEnv();

    expect(process.env.MAMBA_REMOTE_CONNECT_TIMEOUT_SECS).toBe("42");
    expect(process.env.MAMBA_REMOTE_MAX_RETRIES).toBe("5");
  });
});
