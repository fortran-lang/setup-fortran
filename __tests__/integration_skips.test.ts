import {
  cxxTooOldForSdkHeaders,
  macosSdkMajor,
  parseBundledClangMajor,
  windowsFlangCxxSkipReason,
  type WindowsFlangCxxContext,
} from "../src/integration_skips";

const nativeFlang = (
  overrides: Partial<WindowsFlangCxxContext> = {},
): WindowsFlangCxxContext => ({
  isWindows: true,
  isFlang: true,
  isMSYS2: false,
  bundledClangMajor: 20,
  ...overrides,
});

describe("parseBundledClangMajor", () => {
  it("reads the major from a native Windows flang-verified CXX path", () => {
    expect(
      parseBundledClangMajor(
        "C:\\hostedtoolcache\\windows\\flang-verified\\20.1.8\\arm64\\bin\\clang++.exe",
      ),
    ).toBe(20);
    expect(
      parseBundledClangMajor(
        "C:/hostedtoolcache/windows/flang-verified/23.1.0/x64/bin/clang++.exe",
      ),
    ).toBe(23);
  });

  it("returns undefined for MSYS2 and system companions", () => {
    expect(
      parseBundledClangMajor("C:\\msys64\\clangarm64\\bin\\clang++.exe"),
    ).toBeUndefined();
    expect(parseBundledClangMajor("/usr/bin/clang++")).toBeUndefined();
    expect(parseBundledClangMajor(undefined)).toBeUndefined();
  });
});

describe("macosSdkMajor", () => {
  it.each([
    ["26.2", 26],
    ["26", 26],
    [" 26.0", 26],
    ["15.2", 15],
  ])("reads the SDK major from %p", (sdkVersion, expected) => {
    expect(macosSdkMajor(sdkVersion)).toBe(expected);
  });

  it("returns undefined for missing or unrecognizable versions", () => {
    expect(macosSdkMajor(undefined)).toBeUndefined();
    expect(macosSdkMajor("")).toBeUndefined();
    expect(macosSdkMajor("unknown")).toBeUndefined();
  });
});

describe("cxxTooOldForSdkHeaders", () => {
  it("skips any companion older than 13 regardless of SDK", () => {
    expect(cxxTooOldForSdkHeaders(12, true, 15)).toBe(true);
    expect(cxxTooOldForSdkHeaders(12, false, undefined)).toBe(true);
  });

  it("skips clang 13-18 only with the macOS 26 SDK", () => {
    expect(cxxTooOldForSdkHeaders(18, true, 26)).toBe(true);
    expect(cxxTooOldForSdkHeaders(18, true, 15)).toBe(false);
    expect(cxxTooOldForSdkHeaders(18, true, undefined)).toBe(false);
  });

  it("does not skip clang 19+ or non-clang companions", () => {
    expect(cxxTooOldForSdkHeaders(19, true, 26)).toBe(false);
    expect(cxxTooOldForSdkHeaders(23, true, 26)).toBe(false);
    expect(cxxTooOldForSdkHeaders(14, false, 26)).toBe(false);
  });
});

describe("windowsFlangCxxSkipReason", () => {
  it("skips the exact flang 20 windows-11-arm companion from CI", () => {
    const cxx =
      "C:\\hostedtoolcache\\windows\\flang-verified\\20.1.8\\arm64\\bin\\clang++.exe";
    expect(
      windowsFlangCxxSkipReason(
        nativeFlang({ bundledClangMajor: parseBundledClangMajor(cxx) }),
      ),
    ).toContain("Clang 22+");
  });

  it("skips native Windows flang whose bundled clang is older than 22", () => {
    expect(
      windowsFlangCxxSkipReason(nativeFlang({ bundledClangMajor: 21 })),
    ).toContain("Clang 22+");
  });

  it("does not skip clang 22 or newer", () => {
    expect(
      windowsFlangCxxSkipReason(nativeFlang({ bundledClangMajor: 22 })),
    ).toBeUndefined();
    expect(
      windowsFlangCxxSkipReason(nativeFlang({ bundledClangMajor: 23 })),
    ).toBeUndefined();
  });

  it("does not skip MSYS2, other platforms, other compilers, or unknown companions", () => {
    expect(
      windowsFlangCxxSkipReason(nativeFlang({ isMSYS2: true })),
    ).toBeUndefined();
    expect(
      windowsFlangCxxSkipReason(nativeFlang({ isWindows: false })),
    ).toBeUndefined();
    expect(
      windowsFlangCxxSkipReason(nativeFlang({ isFlang: false })),
    ).toBeUndefined();
    expect(
      windowsFlangCxxSkipReason(nativeFlang({ bundledClangMajor: undefined })),
    ).toBeUndefined();
  });
});
