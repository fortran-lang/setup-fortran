import { micromambaInstaller, MICROMAMBA_VERSION } from "../src/micromamba";
import { Arch, OS } from "../src/types";

describe("Micromamba installer metadata", () => {
  it.each([
    [OS.Linux, Arch.X64],
    [OS.Linux, Arch.ARM64],
    [OS.MacOS, Arch.X64],
    [OS.MacOS, Arch.ARM64],
    [OS.Windows, Arch.X64],
  ])("pins a versioned installer for %s %s", (os, arch) => {
    const installer = micromambaInstaller(os, arch);

    expect(installer.url).toContain(`/download/${MICROMAMBA_VERSION}/`);
    expect(installer.url).not.toContain("/latest/");
    expect(installer.filename).toMatch(/^micromamba-/);
    expect(installer.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects unsupported platforms", () => {
    expect(() => micromambaInstaller(OS.Windows, Arch.ARM64)).toThrow(
      "unavailable",
    );
  });
});
