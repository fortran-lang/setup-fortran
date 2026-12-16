import {
  Compiler,
  OS,
  type InstallationResult,
  type Inputs,
} from "../../types";
import { installDebian, installDebianNg } from "./debian";

export async function installNVFortran(
  inputs: Inputs,
): Promise<InstallationResult> {
  if (inputs.os !== OS.Linux) {
    throw new Error(
      `${inputs.compiler} is only supported on Linux. Got: ${inputs.os}`,
    );
  }
  return inputs.compiler === Compiler.NVFortranNg
    ? await installDebianNg(inputs)
    : await installDebian(inputs);
}
